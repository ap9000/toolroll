import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.LeadSelection
import struct ToolrollShared.LeadPickerState
import struct ToolrollShared.LeadModel

public struct SetupWorkbenchView: View {
    @Bindable var store: WorkbenchStore

    public init(store: WorkbenchStore) {
        self.store = store
    }

    public var body: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Toolroll")
                    .font(DesignTokens.typeLargeTitle)
                    .accessibilityAddTraits(.isHeader)
                Text(store.activeProfile.isDemo ? "Demo workspace · Offline preview" : store.activeProfile.displayTitle)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.top, 24)

            WorkspaceForm {
                SetupSections(store: store)
            }
            .scrollContentBackground(.hidden)

            SetupRefusal(store: store, inset: true)
            HairlineDivider()
            HStack {
                Menu("More options") {
                    if !store.isLocalSession && (store.client != nil || store.activeProfile.isDemo) {
                        Button(store.activeProfile.isDemo ? "Leave demo and start Toolroll on this Mac" : "Start Toolroll on this Mac") {
                            Task { await store.startLocalEngine() }
                        }
                    }
                    if store.client != nil || store.activeProfile.isDemo {
                        Button("Connect remote server…") { store.showWorkspacePairing() }
                    }
                    Button("Pair iPhone…") { store.showPhonePairing() }
                    if !store.activeProfile.isDemo {
                        Button("Rescan") { Task { await store.refreshSetupState() } }
                    }
                }
                .fixedSize()
                Spacer()
                if let first = store.allProjects.first {
                    Button("Start chat in \(first)") { store.startFirstChatFromSetup(in: first) }
                        .lineLimit(1).truncationMode(.middle).help(first)
                }
                let offlineSetup = store.client == nil && !store.activeProfile.isDemo && !store.isAutoConnectingLocal
                if offlineSetup {
                    Button("Start working") { store.completeSetup() }
                        .fixedSize()
                } else {
                    Button("Start working") { store.completeSetup() }
                        .buttonStyle(.borderedProminent)
                        .keyboardShortcut(.defaultAction)
                        .fixedSize()
                }
            }
            .padding(20)
        }
        .frame(maxWidth: 700)
        .frame(maxWidth: .infinity)
        .task { await store.refreshSetupState() }
        .workspaceBackground()
    }
}

struct SetupRefusal: View {
    let store: WorkbenchStore
    var inset = false

    var body: some View {
        if let notice = store.notice, notice.kind == .refusal, notice.message != store.modelChangeError {
            Label(notice.message, systemImage: "xmark.circle.fill")
                .foregroundStyle(ToolrollPalette.danger)
                .textSelection(.enabled)
                .padding(.horizontal, inset ? 20 : 0)
                .padding(.vertical, inset ? 10 : 0)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct SetupSections: View {
    let store: WorkbenchStore
    var showProjects = true
    @State private var showAllDiscoveredRepos = false
    @State private var connectingRepoPath: String?
    @State private var copiedInstallCommand = false

    var body: some View {
        if showProjects && store.client == nil && !store.activeProfile.isDemo && !store.isAutoConnectingLocal {
            Section("Toolroll on this Mac") {
                Text("Toolroll isn’t connected.")
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: DesignTokens.spaceSm) {
                    Button("Start Toolroll") {
                        Task { await store.startLocalEngine() }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(store.busyLabel != nil)
                    Button("Connect remote server…") {
                        store.showWorkspacePairing()
                    }
                    .disabled(store.busyLabel != nil)
                    if store.busyLabel != nil {
                        ProgressView()
                            .controlSize(.small)
                            .accessibilityLabel("Starting Toolroll")
                    }
                }
            }
        } else {
            AgentsSection(store: store)
        }
        if showProjects && (store.client != nil || store.activeProfile.isDemo) {
            Section("Projects") {
                ForEach(store.allProjects, id: \.self) { project in
                    Label(project, systemImage: "folder")
                }
                if !store.activeProfile.isDemo, store.client != nil {
                    if store.isLocalSession {
                        Button("Add project…") { store.isAddProjectSheetOpen = true }
                    } else {
                        Button("Manage projects in browser…") { store.openInBrowser(path: "/settings/projects") }
                    }
                }
            }
            let repos = store.unconnectedGitRepos
            if store.isLocalSession && !repos.isEmpty {
                Section("Other repositories") {
                    ForEach(repos.prefix(showAllDiscoveredRepos ? repos.count : 6)) { repo in
                        discoveredRepoRow(repo)
                    }
                    if repos.count > 6 {
                        Button(showAllDiscoveredRepos ? "Show fewer" : "Show all \(repos.count)") {
                            showAllDiscoveredRepos.toggle()
                        }
                        .buttonStyle(.link)
                    }
                }
            }
        }
        if !store.activeProfile.isDemo, !store.isLocalSession, let command = store.missingRuntimeInstallCommand {
            Section("Install Toolroll to run agents on this Mac") {
                LabeledContent {
                    Button(copiedInstallCommand ? "Copied" : "Copy") {
                        NSPasteboard.general.clearContents()
                        copiedInstallCommand = NSPasteboard.general.setString(command, forType: .string)
                    }
                    .accessibilityLabel(copiedInstallCommand ? "Install command copied" : "Copy install command")
                } label: {
                    Text(command).monospaced().textSelection(.enabled)
                }
            }
            .onChange(of: store.missingRuntimeInstallCommand) { _, _ in
                copiedInstallCommand = false
            }
        }
    }

    private func discoveredRepoRow(_ repo: DiscoveredGitRepo) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "folder")
                .foregroundStyle(.secondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                HStack {
                    Text(repo.name).fontWeight(.semibold)
                    if let branch = repo.branch, !branch.isEmpty {
                        Text(branch).font(.callout.monospaced()).foregroundStyle(.secondary)
                    }
                }
                Text((repo.path as NSString).abbreviatingWithTildeInPath)
                    .font(.callout.monospaced()).foregroundStyle(.secondary)
                    .lineLimit(1).truncationMode(.middle).help(repo.path)
            }
            Spacer()
            Button(connectingRepoPath == repo.path ? "Connecting…" : "Connect") {
                connectingRepoPath = repo.path
                Task { [sender = store.sender] in
                    await store.addLocalProject(path: repo.path, from: sender)
                    connectingRepoPath = nil
                }
            }
            .fixedSize()
            .disabled(connectingRepoPath != nil || store.client == nil)
            .accessibilityLabel(connectingRepoPath == repo.path ? "Connecting \(repo.name)" : "Connect \(repo.name)")
        }
    }
}

extension AgentRow {
    enum SetupAction { case install, signIn }

    var needsEnable: Bool {
        state != "not-installed" && state != "signed-out" &&
            (build?.mark == "check it first" || (chat?.ready == false && chat?.mark == "check it first"))
    }

    var setupAction: SetupAction? {
        guard !ready else { return nil }
        switch state {
        case "not-installed" where setup.canInstall && setup.install != nil: return .install
        case "signed-out" where setup.canSignIn, "unknown" where setup.canSignIn: return .signIn
        default: return nil
        }
    }
}

struct LeadComposerControls: View {
    let store: WorkbenchStore
    var draft: ReferenceWritableKeyPath<AccountChats, ComposerDraft> = \.home
    var short = false
    var lead = true

    var body: some View {
        HStack(alignment: .top, spacing: short ? DesignTokens.spaceSm : DesignTokens.spaceMd) {
            if lead, store.modelsRead.canChange {
                let scope = store.activeProfile.isDemo ? "installation" : (store.resolvedProjectPath(for: store.selectedProject) ?? "installation")
                MacLeadModel(store: store, scope: scope, short: short)
                    .equatable().id(scope).id(store.accountMark)
            }
            if !short {
                Spacer(minLength: 0)
                NewLeadTaskButton(store: store, draft: draft)
            }
        }
    }
}

struct NewLeadTaskButton: View {
    let store: WorkbenchStore
    let draft: ReferenceWritableKeyPath<AccountChats, ComposerDraft>

    var body: some View {
        Button {
            store.chats.newTask.prefill = draft
            store.isNewTaskSheetOpen = true
        } label: {
            Label("New task", systemImage: "square.and.pencil")
                .font(DesignTokens.typeCallout.weight(.medium))
                .fixedSize()
                .frame(minWidth: DesignTokens.targetDesktop, minHeight: DesignTokens.targetDesktop)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("New task")
    }
}

@MainActor @Observable
final class MacLeadPicker {
    private(set) var state = LeadPickerState<LeadSettings>()

    func refresh(_ store: WorkbenchStore, scope: String) {
        guard state.pending == nil else { return }
        state.refreshing()
        store.leadSettings.invalidate(store.accountMark.uuidString + scope)
    }

    func load(_ store: WorkbenchStore, scope: String, failure: String? = nil) async {
        let client = store.client
        let key = store.accountMark.uuidString + scope
        let revision = store.leadSettingsRevision
        state.refreshing()
        do {
            let result = try await store.leadSettings.read(key) { [store, scope] in
                if store.activeProfile.isDemo { return .sample(store.sampleLeadEffort) }
                guard let client else { throw ToolrollClientError.refused("Connect to a workspace.") }
                return try await client.fetchLead(scope: scope)
            }
            guard !Task.isCancelled, store.client === client, result.scope == scope else { return }
            let empty = result.catalog.isEmpty && result.model == nil
            state.loaded(result, revision: revision, failure: failure ?? (empty ? "No Lead models available." : nil))
        } catch {
            if !Task.isCancelled && store.client === client { state.failed(failure ?? error.localizedDescription) }
        }
    }

    @discardableResult
    func pick(_ selection: LeadSelection, store: WorkbenchStore, scope: String) -> Task<Void, Never>? {
        guard let read = state.read, read.scope == scope, store.modelsRead.canChange,
              store.modelPasswordPrompt == nil, store.busyLabel == nil,
              state.beginSave(selection, revision: store.leadSettingsRevision) else { return nil }
        let revision = store.leadSettingsRevision
        return Task { [sender = store.sender] in
            guard store.still(sender) != nil, store.client === sender.client else { return }
            guard revision == store.leadSettingsRevision else {
                await load(store, scope: scope, failure: "The Lead changed. Choose again.")
                return
            }
            let saved = await store.saveLead(read, selection: selection, from: sender)
            guard store.still(sender) != nil, store.client === sender.client else { return }
            if store.modelPasswordPrompt != nil {
                state.loaded(read, revision: revision)
                return
            }
            let failure = saved ? nil : store.modelChangeError ?? "Couldn’t save the model. Try again."
            if !saved { store.leadSettings.invalidate(store.accountMark.uuidString + scope) }
            await load(store, scope: scope, failure: failure)
        }
    }
}

struct MacLeadModel: View, Equatable {
    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.store === rhs.store && lhs.scope == rhs.scope && lhs.onDemand == rhs.onDemand && lhs.short == rhs.short
    }

    let store: WorkbenchStore
    let scope: String
    var onDemand = false
    var short = false
    @State private var picker = MacLeadPicker()
    @State private var visible = false
    @State private var open = false
    @State private var reload = 0
    private var wanted: Bool {
        onDemand ? open || picker.state.read != nil || store.activeProfile.isDemo || reload > 0 : short || visible
    }

    var body: some View {
        let state = picker.state
        let read = state.read
        let groups = read?.catalog ?? []
        let busy = store.busyLabel != nil || store.modelPasswordPrompt != nil
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            LeadModelMenu(groups.map { .init($0.provider, $0.label, $0.options) }, digest: read?.digest, current: read?.selection,
                          unavailable: read?.effortUnavailable == true, working: store.leadIsWorking,
                          presented: $open, failure: state.problem, short: short, pending: state.pending,
                          ready: !busy && store.modelsRead.canChange && state.ready(store.leadSettingsRevision),
                          needsReload: state.needsReload, reload: refresh, pick: pick)
                .equatable()
                .environment(\.providerMark) { id, size in
                    guard ProviderBrandGlyph.image(for: id) != nil else { return nil }
                    return AnyView(ProviderBrandGlyph(provider: id, size: size))
                }
                .disabled((busy && state.pending == nil) || (!onDemand && !short && read == nil && state.problem == nil && !open))
            if !short, !open, let problem = state.problem {
                Text(problem).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
            }
            if !short, store.changingLead, store.modelPasswordPrompt != nil { ModelChangeFeedback(store: store) }
        }
        .afterLeadFrame(short ? .constant(true) : $visible)
        .task(id: [String(wanted), String(store.leadSettingsRevision), String(reload)]) {
            guard wanted, picker.state.pending == nil else { return }
            await picker.load(store, scope: scope)
        }
    }

    private func refresh() {
        picker.refresh(store, scope: scope)
        reload += 1
    }

    private func pick(_ selection: LeadSelection) {
        guard let operation = picker.pick(selection, store: store, scope: scope) else { return }
        let closedOnPick = !open
        let closeAfterSave = short && selection.notice(previous: picker.state.read?.selection) == nil
        Task {
            await operation.value
            if store.modelPasswordPrompt != nil || (closeAfterSave && picker.state.problem == nil) { open = false }
            else if closedOnPick && picker.state.problem != nil { open = true }
        }
    }
}

struct LeadSettingsSection: View {
    @Bindable var store: WorkbenchStore
    @State var scope = "installation"
    @State private var projects: [LeadSettings.Project] = []
    @State private var read: LeadSettings?
    @State private var selection = LeadSelection(provider: nil, model: nil, effort: nil)
    @State private var problem: String?
    @State private var reload = 0

    var body: some View {
        Section("Lead") {
            if !projects.isEmpty {
                Picker("Project", selection: Binding(get: { scope }, set: { next in
                    guard next != scope else { return }
                    read = nil
                    scope = next
                })) {
                    Text("All projects").tag("installation")
                    ForEach(projects) { project in Text(project.name).tag(project.id) }
                }
            }
            if let problem {
                Text(problem).foregroundStyle(.secondary)
                Button("Reload") { reload += 1 }
                if !store.activeProfile.isDemo {
                    Button("Open in browser") { store.openInBrowser(path: "/settings/lead") }
                }
            } else if let read, read.scope == scope {
                LeadSettingsEditor(store: store, read: read, selection: $selection)
            } else {
                ProgressView("Loading Lead…")
            }
        }
        .disabled(store.modelPasswordPrompt != nil || store.busyLabel != nil)
        .task(id: [scope, String(store.leadSettingsRevision), String(reload)]) {
            let client = store.client
            let requested = scope
            read = nil
            problem = nil
            do {
                let result: LeadSettings
                if store.activeProfile.isDemo { result = .sample(store.sampleLeadEffort) }
                else if let client { result = try await client.fetchLead(scope: requested) }
                else { throw ToolrollClientError.refused("Connect to a workspace.") }
                guard !Task.isCancelled, store.client === client, result.scope == scope else { return }
                store.leadSettings.remember(result, scope: store.accountMark.uuidString + requested)
                projects = result.projects
                read = result
                selection = result.selection
            } catch {
                if !Task.isCancelled, store.client === client, requested == scope { problem = error.localizedDescription }
            }
        }
        if store.changingLead && (store.modelPasswordPrompt != nil || store.modelChangeError != nil) {
            Section {
                ModelChangeFeedback(store: store)
                if store.modelChangeError != nil {
                    Button("Reload Lead") {
                        store.cancelModelChange()
                        reload += 1
                    }
                }
            }
        }
    }
}

struct LeadSettingsEditor: View {
    let store: WorkbenchStore
    let read: LeadSettings
    @Binding var selection: LeadSelection

    var body: some View {
        let agent = read.catalog.first { $0.provider == selection.provider }
        let model = agent?.options.first { $0.value == selection.model }
        Picker("Agent", selection: Binding(get: { selection.provider }, set: { id in
            if let option = read.catalog.first(where: { $0.provider == id })?.options.first {
                selection.select(id, option)
            }
        })) {
            if agent == nil { Text(read.provider ?? "Choose an agent").tag(read.provider ?? "") }
            ForEach(read.catalog) { Text($0.label).tag($0.provider) }
        }
        if let agent {
            Picker("Model", selection: Binding(get: { selection.model }, set: { id in
                if let next = agent.options.first(where: { $0.value == id }) { selection.select(agent.provider, next) }
            })) {
                if model == nil { Text(selection.model).tag(selection.model) }
                let titles = LeadModel.titles(agent.options, showPrices: true)
                ForEach(Array(agent.options.enumerated()), id: \.element.value) { index, option in
                    Text(titles[index]).tag(option.value)
                }
            }
            LeadEffortPicker(model: model, effort: $selection.effort,
                             unavailable: read.effortUnavailable == true && selection == read.selection)
        }
        HStack {
            if read.overridden {
                Button("Reset to defaults") {
                    Task { [sender = store.sender] in await store.saveLead(read, selection: nil, from: sender) }
                }
            }
            Spacer()
            Button("Save Lead") {
                Task { [sender = store.sender, selection] in await store.saveLead(read, selection: selection, from: sender) }
            }
            .disabled(model == nil || (selection == read.selection && read.effortUnavailable != true && (read.overridden || read.scope == "installation")))
        }
    }
}

struct AgentsSection: View {
    @Bindable var store: WorkbenchStore
    private var showMoreAgents: Bool { store.expandAgentSetup }
    @State private var confirmingInstallAgent: AgentRow?
    @State private var checkingAgent: AgentRow?
    @State private var keyingAgent: AgentRow?
    @State private var searchRole: String?
    @State private var showingOverrides = false
    @State private var showTasks = false

    var body: some View {
        let agents = store.agentsRead.agents.filter { $0.id != "gemini" }
        let available = agents.filter { $0.state == "not-installed" && !$0.ready }
        if store.modelsRead.canChange {
            LeadSettingsSection(store: store).id(store.client.map(ObjectIdentifier.init)).id(store.activeProfile.isDemo)
        }
        Section("Agents") {
            if agents.isEmpty {
                if store.isLoading || store.isAutoConnectingLocal {
                    ProgressView("Checking agents…").controlSize(.small)
                } else {
                    Text(store.agentsRead.lines.first ?? "Connect a workspace to see your agents.")
                        .foregroundStyle(.secondary)
                }
            }
            ForEach(agents.filter { !available.contains($0) }) { agent in
                agentRow(agent)
            }
            if let problem = store.modelsRead.problem {
                Text(problem).foregroundStyle(.secondary)
            }
            if searchRole == nil && !store.changingLead {
                ModelChangeFeedback(store: store)
            }
            if !available.isEmpty {
                if showMoreAgents {
                    ForEach(available) { agent in agentRow(agent) }
                }
                Button { store.expandAgentSetup.toggle() } label: {
                    Label(showMoreAgents ? "Show fewer agents" : "Add an agent",
                          systemImage: showMoreAgents ? "minus.circle" : "plus.circle")
                }
                .buttonStyle(.link)
            }
        }

        Section("Default for new chats") {
            LabeledContent("Direct Chat") { ChatModelMenu(store: store) }
                .sheet(isPresented: Binding(
                    get: { store.activeAgentSetupTitle != nil },
                    set: { open in
                        if !open && store.activeAgentSetupTitle != nil {
                            Task { await store.finishAgentSetupAndRecheck() }
                        }
                    }
                )) {
                    if let title = store.activeAgentSetupTitle {
                        AgentSetupSheet(store: store, title: title)
                    }
                }
                .sheet(item: $keyingAgent) { agent in
                    AddProviderKeySheet(store: store, agent: agent)
                }
        }
        Section {
            DisclosureGroup("Task defaults", isExpanded: $showTasks) {
                Text("Workflows and role assignments can override these models.")
                    .font(.callout).foregroundStyle(.secondary)
                ForEach(store.modelsRead.roles.filter(\.isPrimaryRole)) { role in
                    roleMenu(role)
                }
                if store.modelsRead.canChange, let offer = store.modelsRead.reviewSuggestion {
                    let digest = store.modelsRead.digest
                    VStack(alignment: .leading, spacing: 8) {
                        Text(offer.words).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        HStack {
                            Button(offer.action) { Task { [sender = store.sender] in await store.respondToReviewSuggestion(offer, digest: digest, dismiss: false, from: sender) } }
                            Button("Dismiss") { Task { [sender = store.sender] in await store.respondToReviewSuggestion(offer, digest: digest, dismiss: true, from: sender) } }
                                .buttonStyle(.link)
                        }
                    }
                    .disabled(store.busyLabel != nil || store.modelPasswordPrompt != nil)
                }
                let overrides = store.modelsRead.roles.filter { !$0.isPrimaryRole }
                if !overrides.isEmpty {
                    DisclosureGroup("Model overrides", isExpanded: $showingOverrides) {
                        ForEach(overrides) { role in roleMenu(role) }
                    }
                }
            }
            let unchecked = agents.filter { $0.needsEnable }
            if !unchecked.isEmpty && !store.activeProfile.isDemo {
                DisclosureGroup("Agent checks") {
                    ForEach(unchecked) { agent in
                        DisclosureGroup(isExpanded: Binding(
                            get: { checkingAgent?.id == agent.id },
                            set: { checkingAgent = $0 ? agent : nil }
                        )) {
                            if checkingAgent?.id == agent.id {
                                CheckAgentSheet(store: store, agent: agent, close: { checkingAgent = nil })
                                    .id(agent.id)
                            }
                        } label: { Text(agent.name) }
                    }
                }
            }
        }
    }

    private func roleMenu(_ role: ModelRoleSummary) -> some View {
        ModelRoleMenu(store: store, role: role, taskId: nil, showPrices: true) { searchRole = role.key }
            .popover(isPresented: Binding(
                get: { searchRole == role.key },
                set: { if !$0 { searchRole = nil } }
            )) {
                ModelPickerPopover(store: store, initialRoleKey: role.key, showPrices: true) { searchRole = nil }
            }
    }

    private func runSetup(_ kind: String, agent: AgentRow) {
        Task { await store.runAgentSetup(kind: kind, agent: agent) }
    }

    private func agentRow(_ agent: AgentRow) -> some View {
        let confirming = confirmingInstallAgent == agent
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                ProviderBrandGlyph(provider: agent.id)
                VStack(alignment: .leading, spacing: 2) {
                    Text(agent.id == "antigravity" ? "Antigravity (Gemini)" : agent.name).font(.body.weight(.semibold))
                    if agent.state == "not-installed" && !agent.ready {
                        Label(detail(agent), systemImage: Vocabulary.Status.notInstalled.sf)
                            .font(.callout).foregroundStyle(.secondary)
                    } else if agent.ready || agent.state == "signed-in" {
                        HStack(spacing: 6) {
                            Circle()
                                .fill(ToolrollPalette.success)
                                .frame(width: 6, height: 6)
                                .accessibilityHidden(true)
                            Text(detail(agent)).font(.callout).foregroundStyle(.secondary)
                        }
                    } else {
                        Text(detail(agent)).font(.callout).foregroundStyle(.secondary)
                    }
                }
                Spacer()
                HStack(spacing: 8) {
                    if agent.id == "openrouter" && agent.state == "signed-out" && !store.activeProfile.isDemo {
                        Button("Add key") {
                            keyingAgent = agent
                        }
                        .fixedSize()
                        .accessibilityLabel("Add API key for \(agent.name)")
                    }
                    switch agent.setupAction {
                    case .signIn:
                        Button("Sign in") { runSetup("sign-in", agent: agent) }
                            .fixedSize()
                            .accessibilityLabel("Sign in to \(agent.name)")
                    case .install:
                        Button(confirming ? "Cancel" : "Install") {
                            confirmingInstallAgent = confirming ? nil : agent
                        }
                        .fixedSize()
                        .accessibilityLabel(confirming ? "Cancel installing \(agent.name)" : "Install \(agent.name)")
                    case nil:
                        EmptyView()
                    }
                }
            }
            if confirming, agent.setupAction == .install, let command = agent.setup.install {
                HStack(spacing: 10) {
                    Text("Install \(agent.name) automatically on this Mac.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    Spacer()
                    Button("Confirm install") {
                        confirmingInstallAgent = nil
                        runSetup("install", agent: agent)
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .help(command)
                    .accessibilityLabel("Confirm installing \(agent.name)")
                }
            }
        }
        .padding(.vertical, 2)
    }

    private func detail(_ agent: AgentRow) -> String {
        if agent.ready || agent.state == "signed-in" {
            guard agent.needsEnable else { return "Signed in" }
            return agent.chat?.supported == true && agent.chat?.ready == false
                ? "Signed in · Direct Chat and tasks need a check"
                : "Signed in · Tasks need a check"
        }
        if agent.id == "openrouter" && agent.state == "signed-out" {
            return "API key required"
        }
        if agent.state == "signed-out" { return "Signed out" }
        return agent.state == "not-installed" ? Vocabulary.Status.notInstalled.word : "Needs setup"
    }
}

private struct AgentSetupSheet: View {
    @Bindable var store: WorkbenchStore
    let title: String
    @Environment(\.dismiss) private var dismiss

    @State private var showSetupTerminal = false
    @State private var openedSignInURL: URL?
    @State private var copiedSignInLink = false
    @State private var signInCode = ""
    @State private var signInCodeSent = false
    @State private var copiedDeviceCode = false

    private var setupSession: LiveTerminalSession? { store.activeAgentSetupSession }

    var body: some View {
        let wantsCode = setupSession?.needsSignInCodePrompt == true
        let deviceCode = setupSession?.detectedDeviceCode
        let signInURL = setupSession?.detectedSignInURL

        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                if let program = setupSession?.program, !program.isEmpty {
                    ProviderBrandGlyph(provider: program, size: 26)
                } else {
                    ProgressView().controlSize(.small)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(DesignTokens.typeTitle2)
                        .foregroundStyle(ToolrollPalette.ink)
                        .accessibilityAddTraits(.isHeader)
                    Text(wantsCode
                         ? (signInCodeSent ? "Verifying your code…" : "Paste the code from your browser below to finish signing in.")
                         : deviceCode != nil
                             ? "Enter this one-time code on the sign-in page in your browser."
                             : signInURL != nil
                                 ? "Finish signing in in your browser — keep this sheet open so sign-in completes."
                                 : "Starting sign-in… your browser will open automatically as soon as the link is ready.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                ProgressView().controlSize(.small)
            }

            if let deviceCode {
                HStack(spacing: 10) {
                    Text(deviceCode)
                        .font(.system(size: 16, weight: .semibold, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                        .textSelection(.enabled)
                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(deviceCode, forType: .string)
                        copiedDeviceCode = true
                    } label: {
                        Label(copiedDeviceCode ? "Copied" : "Copy code", systemImage: copiedDeviceCode ? "checkmark" : "doc.on.doc")
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    Spacer(minLength: 0)
                }
            }

            if wantsCode, let setupSession {
                HStack(spacing: 8) {
                    SecureField("Paste code from browser…", text: $signInCode)
                        .toolrollField()
                        .accessibilityLabel("Sign-in code")
                        .onSubmit { submitCode(to: setupSession) }
                    Button("Submit code") { submitCode(to: setupSession) }
                        .buttonStyle(KitButtonStyle(.primary, compact: true))
                        .disabled(signInCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }

            if let signInURL {
                HStack(spacing: 8) {
                    Button {
                        NSWorkspace.shared.open(signInURL)
                    } label: {
                        Label("Open sign-in page", systemImage: "safari")
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))

                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(signInURL.absoluteString, forType: .string)
                        copiedSignInLink = true
                    } label: {
                        Label(copiedSignInLink ? "Copied link" : "Copy link", systemImage: copiedSignInLink ? "checkmark" : "doc.on.doc")
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))

                    Spacer(minLength: 0)
                }
            }

            if let setupSession {
                VStack(alignment: .leading, spacing: 6) {
                    Button {
                        showSetupTerminal.toggle()
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: showSetupTerminal ? "chevron.down" : "chevron.right")
                                .font(.system(size: 10, weight: .semibold))
                            Text(showSetupTerminal ? "Hide terminal output" : "Show terminal output")
                                .font(.footnote)
                        }
                        .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)

                    if showSetupTerminal {
                        TerminalSurfaceHostView(session: setupSession)
                            .frame(height: 180)
                            .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                    }
                }
                .onChange(of: setupSession.detectedSignInURL, initial: true) { _, next in
                    guard let next, openedSignInURL != next else { return }
                    openedSignInURL = next
                    copiedSignInLink = false
                    signInCodeSent = false
                    NSWorkspace.shared.open(next)
                }
                .onChange(of: setupSession.isExited) { _, exited in
                    if exited {
                        finish()
                    }
                }
            }

            HStack {
                Spacer()
                Button("Cancel") { finish() }
                    .buttonStyle(KitButtonStyle(.ghost))
                    .keyboardShortcut(.cancelAction)
                Button("I’ve signed in") { finish() }
                    .buttonStyle(KitButtonStyle(wantsCode ? .ghost : .primary))
            }
        }
        .padding(20)
        .frame(width: 500)
        .workspaceBackground()
    }

    private func submitCode(to session: LiveTerminalSession) {
        if session.submitSignInCode(signInCode) {
            signInCode = ""
            signInCodeSent = true
        }
    }

    private func finish() {
        dismiss()
        Task { await store.finishAgentSetupAndRecheck() }
    }
}

struct CheckAgentSheet: View {
    @Bindable var store: WorkbenchStore
    let agent: AgentRow
    let close: (() -> Void)?
    @Environment(\.dismiss) private var dismiss
    @State private var model: String
    @State private var billing = ""
    private let project: String?
    @State private var password: String = ""
    @State private var needsPassword = false
    @State private var showOptions = false
    @State private var busy = false
    @State private var errorText: String?
    @State private var statusText: String?

    init(store: WorkbenchStore, agent: AgentRow, close: (() -> Void)? = nil) {
        self.close = close
        self.store = store
        self.agent = agent
        let selected = store.pickerProject
        let matches = store.projectsRead?.projects.filter { $0.name == selected || $0.path == selected } ?? []
        project = matches.count == 1 ? matches.first?.path : nil
        let suggested = Self.suggestedModels(for: agent.id, store: store).first ?? ""
        _model = State(initialValue: suggested)
        _showOptions = State(initialValue: false)
    }

    private static func suggestedModels(for id: String, store: WorkbenchStore) -> [String] {
        let role = store.modelsRead.roles.first { $0.key == "build" }
        let offered = role?.choices.first { $0.provider == id }?.models.map { String($0.formValue(forProvider: id).dropFirst(id.count + 1)) } ?? []
        if !offered.isEmpty { return offered }
        let provider = AgentChatProvider(rawValue: id == "antigravity" ? "gemini" : id)
        let direct = store.directChatModels(for: provider).map(\.modelId)
        return direct
    }

    var body: some View {
        let suggestions = Self.suggestedModels(for: agent.id, store: store)
        let displayName = agent.id == "antigravity" ? "Antigravity (Gemini)" : agent.name
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                ProviderBrandGlyph(provider: agent.id, size: 24)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Check \(displayName)")
                        .font(DesignTokens.typeTitle2)
                        .foregroundStyle(ToolrollPalette.ink)
                        .accessibilityAddTraits(.isHeader)
                    Text(project.map { "Runs two checks in a temporary copy of \($0). Your provider may charge for them." }
                         ?? "Select a project before running checks.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                if busy {
                    ProgressView().controlSize(.small)
                }
            }

            if needsPassword && statusText == nil {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Toolroll password")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(ToolrollPalette.muted)
                    SecureField("Enter your Toolroll password", text: $password)
                        .toolrollField()
                        .disabled(busy)
                        .onSubmit { startCheck() }
                }
            }

            if let errorText {
                Text(errorText)
                    .font(.callout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let statusText {
                HStack(spacing: 8) {
                    Image(systemName: "clock")
                    Text(statusText)
                        .font(.callout)
                        .foregroundStyle(ToolrollPalette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if suggestions.isEmpty && statusText == nil {
                TextField("Model ID from \(displayName)", text: $model)
                    .toolrollField()
                    .disabled(busy)
            }
            DisclosureGroup(suggestions.isEmpty ? "Billing" : "Model & billing", isExpanded: $showOptions) {
                VStack(alignment: .leading, spacing: 10) {
                    if !suggestions.isEmpty {
                        TextField("Model ID", text: $model)
                            .toolrollField()
                            .accessibilityLabel("Model to test")
                        Picker("Suggested models", selection: $model) {
                            if !suggestions.contains(model) { Text("Custom model").tag(model) }
                            ForEach(suggestions, id: \.self) { id in
                                Text(id).tag(id)
                            }
                        }
                        .pickerStyle(.menu)
                    }
                    Picker("Billing", selection: $billing) {
                        Text("Keep current").tag("")
                        Text("Subscription").tag("subscription")
                        Text("Metered API").tag("metered")
                    }
                    .pickerStyle(.segmented)
                }
                .padding(.top, 8)
            }
            .font(.footnote.weight(.medium))
            .foregroundStyle(ToolrollPalette.muted)
            .disabled(busy || statusText != nil)

            if !suggestions.isEmpty && !showOptions && !model.isEmpty {
                Text(model).font(.callout).fixedSize(horizontal: false, vertical: true)
            }
            if !billing.isEmpty {
                Text(billing == "subscription"
                     ? "This declares the model covered by a subscription. Per-run dollar caps won’t apply."
                     : "This sets metered billing for this model on this runner.")
                    .font(.callout).fixedSize(horizontal: false, vertical: true)
            }

            HStack {
                Spacer()
                Button(statusText == nil ? "Cancel" : "Done") { if let close { close() } else { dismiss() } }
                    .buttonStyle(KitButtonStyle(.ghost))
                    .keyboardShortcut(close == nil ? .cancelAction : nil)
                    .disabled(busy)

                if statusText == nil {
                    Button(busy ? "Starting…" : "Run checks") { startCheck() }
                        .buttonStyle(KitButtonStyle(.primary))
                        .keyboardShortcut(close == nil ? KeyboardShortcut(.return, modifiers: [.command]) : nil)
                        .disabled(busy || project == nil || model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (needsPassword && password.isEmpty))
                }
            }
        }
        .padding(close == nil ? 20 : 8)
        .frame(width: close == nil ? 480 : nil)
        .workspaceBackground()
        .interactiveDismissDisabled(busy)
    }

    private func startCheck() {
        let trimmed = model.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !busy, statusText == nil, !trimmed.isEmpty, let project, let client = store.client else { return }
        busy = true
        errorText = nil
        Task {
            defer { busy = false }
            do {
                let message = try await client.attestAgent(provider: agent.id, model: trimmed, project: project, billing: billing, password: password)
                guard store.client === client else { return }
                statusText = message
                password = ""
                await store.refreshSetupState()
            } catch ToolrollClientError.passwordRequired(let msg) {
                needsPassword = true
                errorText = msg
            } catch {
                errorText = error.localizedDescription
            }
        }
    }
}

struct AddProviderKeySheet: View {
    @Bindable var store: WorkbenchStore
    let agent: AgentRow
    @Environment(\.dismiss) private var dismiss

    @State private var apiKey = ""
    @State private var password = ""
    @State private var busy = false
    @State private var statusText: String?
    @State private var errorText: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 10) {
                ProviderBrandGlyph(provider: agent.id, size: 24)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Connect \(agent.name)")
                        .font(DesignTokens.typeTitle2)
                        .foregroundStyle(ToolrollPalette.ink)
                        .accessibilityAddTraits(.isHeader)
                    Text("Stores your \(agent.name) API key in Toolroll’s local vault and verifies it immediately.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("API key")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(ToolrollPalette.muted)
                SecureField(agent.id == "gemini" ? "AIza…" : "sk-or-v1-…", text: $apiKey)
                    .toolrollField()
                    .accessibilityLabel("API key")
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Toolroll password")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(ToolrollPalette.muted)
                SecureField("Enter your Toolroll password", text: $password)
                    .toolrollField()
                    .accessibilityLabel("Toolroll password")
                    .onSubmit { saveKey() }
            }

            if let errorText {
                Text(errorText)
                    .font(.callout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let statusText {
                HStack(spacing: 8) {
                    Image(systemName: "clock")
                    Text(statusText)
                        .font(.callout)
                        .foregroundStyle(ToolrollPalette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            HStack {
                Spacer()
                Button(statusText == nil ? "Cancel" : "Done") { dismiss() }
                    .buttonStyle(KitButtonStyle(.ghost))
                    .keyboardShortcut(.cancelAction)

                if statusText == nil {
                    Button(busy ? "Saving…" : "Save & verify") { saveKey() }
                        .buttonStyle(KitButtonStyle(.primary))
                        .keyboardShortcut(.return, modifiers: [.command])
                        .disabled(busy || apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || password.isEmpty)
                }
            }
        }
        .padding(20)
        .frame(width: 460)
        .workspaceBackground()
    }

    private func saveKey() {
        let trimmed = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !password.isEmpty, let client = store.client else { return }
        busy = true
        errorText = nil
        Task {
            defer { busy = false }
            do {
                let message = try await client.saveProviderKey(provider: agent.id, value: trimmed, password: password)
                apiKey = ""
                password = ""
                statusText = message
                store.notice = WorkbenchNotice(kind: .info, message: message)
                await store.refreshAll()
                await store.refreshSubscriptionUsage(silent: true)
            } catch {
                errorText = error.localizedDescription
            }
        }
    }
}
