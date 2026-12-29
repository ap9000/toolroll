import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.LeadSelection

public struct SetupWorkbenchView: View {
    @Bindable var store: WorkbenchStore

    public init(store: WorkbenchStore) {
        self.store = store
    }

    public var body: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Toolroll").font(.largeTitle.weight(.semibold))
                Text(store.activeProfile.isDemo ? "Demo workspace · Offline preview" : store.activeProfile.displayTitle)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 20)
            .padding(.top, 24)

            WorkspaceForm {
                Button("Keyboard Shortcuts…") { store.showSettings(.keyboard) }
                SetupSections(store: store)
            }
            .scrollContentBackground(.hidden)

            SetupRefusal(store: store, inset: true)
            Divider()
            HStack {
                Menu("More options") {
                    if !store.isLocalSession {
                        Button(store.activeProfile.isDemo ? "Leave demo and start local engine" : "Start local engine") {
                            Task { await store.startLocalEngine() }
                        }
                    }
                    Button("Connect remote server…") { store.showWorkspacePairing() }
                    Button("Pair phone…") { store.showPhonePairing() }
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
                Button("Start working") { store.completeSetup() }
                    .buttonStyle(.borderedProminent)
                    .keyboardShortcut(.defaultAction)
                    .fixedSize()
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
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .padding(.horizontal, inset ? 20 : 0)
                .padding(.vertical, inset ? 10 : 0)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

struct SetupSections: View {
    let store: WorkbenchStore
    @State private var showAllDiscoveredRepos = false
    @State private var connectingRepoPath: String?

    var body: some View {
        if store.client == nil && !store.activeProfile.isDemo && !store.isAutoConnectingLocal {
            Section("Agents") {
                Button("Connect a workspace…") { store.showSettings(.connection) }
            }
        } else {
            AgentsSection(store: store)
        }
        Section("Projects") {
            ForEach(store.allProjects, id: \.self) { project in
                Label(project, systemImage: "folder")
            }
            if !store.activeProfile.isDemo {
                Button { store.pickAndAddLocalFolder() } label: {
                    Label("Add folder…", systemImage: "folder.badge.plus")
                }
                .buttonStyle(.link)
                .disabled(store.client == nil)
            }
        }
        let repos = store.unconnectedGitRepos
        if !repos.isEmpty {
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
        if !store.activeProfile.isDemo, !store.isLocalSession, let command = store.missingRuntimeInstallCommand {
            Section("Install Toolroll to run agents on this Mac") {
                LabeledContent {
                    Button("Copy") {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(command, forType: .string)
                    }
                } label: {
                    Text(command).monospaced().textSelection(.enabled)
                }
            }
        }
    }

    private func discoveredRepoRow(_ repo: DiscoveredGitRepo) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "folder").foregroundStyle(.secondary)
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
        }
    }
}

extension AgentRow {
    enum SetupAction { case install, signIn }

    var setupAction: SetupAction? {
        guard !ready else { return nil }
        switch state {
        case "not-installed" where setup.canInstall && setup.install != nil: return .install
        case "signed-out" where setup.canSignIn: return .signIn
        default: return nil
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
                ForEach(agent.options) { Text($0.label).tag($0.value) }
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
    @State private var searchRole: String?
    @State private var setupError: String?
    @State private var showingOverrides = false

    var body: some View {
        let agents = store.agentsRead.agents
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
            if let setupError {
                Label(setupError, systemImage: "xmark.circle.fill")
                    .foregroundStyle(.red).textSelection(.enabled)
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

        if let title = store.activeAgentSetupTitle {
            Section(title) {
                if let setupSession = store.activeAgentSetupSession {
                    TerminalSurfaceHostView(session: setupSession)
                        .frame(height: 200)
                }
                Button("Check status") { Task { await store.finishAgentSetupAndRecheck() } }
            }
        }
    }

    private func roleMenu(_ role: ModelRoleSummary) -> some View {
        ModelRoleMenu(store: store, role: role, taskId: nil) { searchRole = role.key }
            .popover(isPresented: Binding(
                get: { searchRole == role.key },
                set: { if !$0 { searchRole = nil } }
            )) {
                ModelPickerPopover(store: store, initialRoleKey: role.key) { searchRole = nil }
            }
    }

    private func runSetup(_ kind: String, agent: AgentRow) {
        setupError = nil
        Task {
            await store.runAgentSetup(kind: kind, agent: agent)
            if store.isProjectSettingsOpen, let notice = store.notice, notice.kind == .refusal {
                setupError = notice.message
            }
        }
    }

    private func agentRow(_ agent: AgentRow) -> some View {
        let confirming = confirmingInstallAgent == agent
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                ProviderBrandGlyph(provider: agent.id)
                VStack(alignment: .leading, spacing: 2) {
                    Text(agent.name).font(.body.weight(.semibold))
                    if agent.state == "not-installed" && !agent.ready {
                        Label(detail(agent), systemImage: Vocabulary.Status.notInstalled.sf)
                            .font(.callout).foregroundStyle(.secondary)
                    } else {
                        Text(detail(agent)).font(.callout).foregroundStyle(.secondary)
                    }
                }
                Spacer()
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
                case nil:
                    EmptyView()
                }
            }
            if confirming, agent.setupAction == .install, let command = agent.setup.install {
                Text(command).font(.callout.monospaced()).textSelection(.enabled)
                Button("Confirm install") {
                    confirmingInstallAgent = nil
                    runSetup("install", agent: agent)
                }
            }
        }
        .padding(.vertical, 2)
    }

    private func detail(_ agent: AgentRow) -> String {
        if !agent.ready, let next = agent.next, !next.isEmpty { return next }
        if agent.ready || agent.state == "signed-in" {
            guard let how = agent.how, !how.isEmpty else { return "Signed in" }
            return how.prefix(1).uppercased() + how.dropFirst() + " · signed in"
        }
        if agent.state == "signed-out" { return agent.setup.key ?? agent.setup.note ?? "Signed out" }
        return agent.setup.note ?? agent.next ?? (agent.state == "not-installed" ? Vocabulary.Status.notInstalled.word : "Status unknown")
    }
}
