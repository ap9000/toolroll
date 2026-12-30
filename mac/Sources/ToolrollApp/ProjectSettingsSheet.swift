import AppKit
import SwiftUI
import ToolrollCore
import enum ToolrollShared.CommandChoice
import ToolrollSharedUI

public struct ProjectSettingsSheet: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.dismiss) private var dismiss

    public init(store: WorkbenchStore) {
        self.store = store
    }

    public var body: some View {
        ProjectSettingsContent(store: store) {
            store.isProjectSettingsOpen = false
            dismiss()
        }
        .id(store.client.map(ObjectIdentifier.init))
        .frame(width: 580, height: 570)
        .workspaceBackground()
    }
}

struct ProjectSettingsContent: View {
    @Bindable var store: WorkbenchStore
    var onClose: (() -> Void)? = nil

    @State private var selectedProjectName: String = ""
    @State private var isLoading = false
    @State private var saving = false
    @State private var saveTask: Task<Void, Never>?
    @State private var snapshot: ToolrollClient.ProjectSettingsSnapshot?
    private enum Refresh { case project, network, concurrency, permissions }
    @State private var failedRefresh: Refresh?
    private struct Edits {
        var command: String?
        var network: (Bool, Bool, String)?
        var limit: Int?
    }
    @State private var edits: [String: Edits] = [:]
    @State private var feedback: (isError: Bool, text: String)? = nil

    @State private var setupCommand: String = ""
    @State private var setupPassword: String = ""

    @State private var networkLocalAny: Bool = false
    @State private var networkOpen: Bool = false
    @State private var networkHosts: String = ""
    @State private var networkPassword: String = ""

    @State private var concurrency: Int = 1

    @State private var newDirectionScope: String = "global"
    @State private var newDirectionText: String = ""
    @State private var isSavingDirection: Bool = false
    @State private var directionsLoaded: Bool?
    @State private var directionEdit: (id: String, text: String, saw: String?)?

    private var activeRepoPath: String? {
        guard !store.activeProfile.isDemo else { return nil }
        return store.projectsRead?.projects.first(where: { $0.name == selectedProjectName })?.path
            ?? store.terminalsResponse?.projects.first(where: {
                $0.name == selectedProjectName
            })?.path
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let onClose {
                HStack {
                    Text("Project settings").font(DesignTokens.typeTitle2).accessibilityAddTraits(.isHeader)
                    Spacer()
                    Button("Done", action: onClose).keyboardShortcut(.cancelAction)
                }
                .padding(DesignTokens.spaceLg)
            }

            if let fb = feedback {
                HStack(spacing: 8) {
                    StatusGlyph(tone: fb.isError ? .failed : .finished)
                    Text(fb.text)
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(fb.isError ? ToolrollPalette.danger : ToolrollPalette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button {
                        feedback = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(DesignTokens.typeCaption.weight(.semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss message")
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 9)
                .background(ToolrollPalette.raised)
                HairlineDivider()
            }

            WorkspaceForm {
                if store.activeProfile.isDemo || store.client == nil {
                    Section {
                        Button("Connect to a workspace…") {
                            onClose?()
                            store.showWorkspacePairing()
                        }
                    }
                } else {
                    Section {
                        if !store.allProjects.isEmpty {
                            Picker("Project", selection: $selectedProjectName) {
                                ForEach(store.allProjects, id: \.self) { name in Text(name).tag(name) }
                            }
                            .disabled(saving || isLoading)
                        } else {
                            Text("No projects yet").foregroundStyle(.secondary)
                        }
                        if store.isLocalSession {
                            Button("Add folder…") { store.pickAndAddLocalFolder() }
                        } else {
                            Button("Manage projects in browser…") { store.openInBrowser(path: "/settings/projects") }
                        }
                    }
                    if let failedRefresh, activeRepoPath != nil {
                        Section("Project settings") {
                            Text(snapshot == nil ? "Couldn’t load settings for \(selectedProjectName)." : "Couldn’t refresh settings. Retry before making changes.")
                                .font(DesignTokens.typeCallout)
                                .foregroundStyle(ToolrollPalette.danger)
                                .fixedSize(horizontal: false, vertical: true)
                            Button("Retry") { Task { await loadSettings(failedRefresh) } }
                                .disabled(isLoading)
                        }
                    } else if let snap = snapshot, snap.repoPath == activeRepoPath {
                        if store.projectSettingsSnapshot != snap {
                            Section {
                                Text("Project settings changed in another window.")
                                Button("Reload") { Task { await loadSettings(.permissions) } }
                                    .disabled(isLoading)
                            }
                        } else if let turbo = snap.turbo {
                            ProjectTurboSection(store: store, snapshot: snap, settings: turbo) { issue, message in
                                guard snapshot == snap, activeRepoPath == snap.repoPath else { return }
                                feedback = (issue, message)
                                await loadSettings(.permissions)
                            }
                            .disabled(isLoading)
                            .id(snap.repoPath + "#\(turbo.version)")
                        } else {
                            Section("Turbo mode") {
                                Button("Turbo mode in web settings…") {
                                    let query = ToolrollClient.formEncoded([("repo", snap.repoPath)])
                                    store.openInBrowser(path: "/settings/project?\(query)#turbo")
                                }
                                .buttonStyle(.link)
                            }
                        }
                        if store.projectSettingsSnapshot == snap {
                            Group {
                                if let client = store.client {
                                    LiveCommandSetting(store: store, client: client, project: snap) { choice, password, unlock in
                                        save(.commands(choice), snap: snap, password: password, unlock: unlock)
                                    }
                                    .id(snap.repoPath)
                                }
                                if snap.canEditNetwork { networkSection(snap) }
                                worktreeSetupSection(snap)
                                concurrencySection(snap)
                            }
                            .disabled(isLoading)
                        }
                    } else if activeRepoPath != nil {
                        Section {
                            ProgressView("Loading settings…").controlSize(.small)
                        }
                    } else if !selectedProjectName.isEmpty {
                        Section("Project settings") {
                            Text("This project isn’t connected.")
                                .foregroundStyle(.secondary)
                        }
                    }
                    if directionsLoaded == true {
                        standingDirectionsSection
                    } else {
                        Section("Standing directions") {
                            if directionsLoaded == nil {
                                ProgressView("Loading directions…")
                            } else {
                                Text("Couldn’t load standing directions.").foregroundStyle(ToolrollPalette.danger)
                                Button("Retry") { directionsLoaded = nil }
                            }
                        }
                    }
                }
            }
        }
        .disabled(saving)
        .onChange(of: store.allProjects, initial: true) { _, projects in
            guard !projects.contains(selectedProjectName) else { return }
            let candidates = [onClose == nil ? nil : store.projectSettingsTargetName, store.selectedRow?.project,
                              store.activeProject, store.selectedProject]
            selectedProjectName = candidates.compactMap { $0 }.first { projects.contains($0) } ?? projects.first ?? ""
        }
        .task(id: directionsLoaded == nil) {
            guard directionsLoaded == nil, !store.activeProfile.isDemo, store.client != nil else { return }
            store.refreshTouchIDState()
            let loaded = await store.loadStandingDirections()
            guard !Task.isCancelled else { return }
            if loaded { newDirectionScope = store.directionScopes.first ?? "" }
            directionsLoaded = loaded
        }
        .task(id: [selectedProjectName, activeRepoPath ?? "", store.pageSessionID.uuidString]) {
            guard !Task.isCancelled else { return }
            clearPasswords()
            if snapshot?.repoPath != activeRepoPath {
                if let snapshot { edits[snapshot.repoPath] = draft(for: snapshot) }
                snapshot = nil
                failedRefresh = nil
                feedback = nil
            }
            guard activeRepoPath != nil else { isLoading = false; return }
            await loadSettings(failedRefresh ?? (snapshot == nil ? .project : .permissions))
        }
        .onChange(of: networkHosts) { networkPassword = "" }
        .onChange(of: networkOpen) { networkPassword = "" }
        .onChange(of: networkLocalAny) { networkPassword = "" }
        .onChange(of: setupCommand) { setupPassword = "" }
        .onChange(of: store.modelsRead.digest) { setupPassword = "" }
        .onDisappear {
            saveTask?.cancel()
            clearPasswords()
        }
    }

    private func clearPasswords() {
        setupPassword = ""
        networkPassword = ""
    }

    private func networkSection(_ snap: ToolrollClient.ProjectSettingsSnapshot) -> some View {
        settingsSection(
            title: "Network and local services",
            badge: snap.networkLocalAny ? "Localhost allowed" : "Localhost blocked",
            subtitle: "Idle tasks need fresh approval. Running tasks keep their current network access."
        ) {
            VStack(alignment: .leading, spacing: 10) {
                Toggle(isOn: $networkLocalAny) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Allow access to local services")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(ToolrollPalette.ink)
                        Text("Includes test servers and other programs listening on the build computer.")
                            .font(.system(size: 11))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                }
                .toggleStyle(.switch)
                .controlSize(.small)

                Toggle(isOn: $networkOpen) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Open outbound network")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(ToolrollPalette.ink)
                        Text("When on, builds can reach any host.")
                            .font(.system(size: 11))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                }
                .toggleStyle(.switch)
                .controlSize(.small)

                if !networkOpen {
                    TextField("Extra hosts, separated by commas or spaces", text: $networkHosts, axis: .vertical)
                        .textFieldStyle(.plain)
                        .font(.system(size: 11.5))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 5))
                }

                approvalRow("Save network", password: $networkPassword, action: .network, snapshot: snap)
            }
        }
    }

    private func worktreeSetupSection(_ snap: ToolrollClient.ProjectSettingsSnapshot) -> some View {
        settingsSection(
            title: "Worktree setup",
            badge: nil,
            subtitle: "Runs once in each new worktree before \(store.worktreeSetupModel.provider) (\(store.worktreeSetupModel.model)) starts."
        ) {
            VStack(alignment: .leading, spacing: 8) {
                TextField("Setup command", text: $setupCommand, axis: .vertical)
                    .accessibilityLabel("Setup command")
                    .textFieldStyle(.plain)
                    .font(.system(size: 11.5, design: .monospaced))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 5))

                approvalRow("Approve setup", password: $setupPassword, action: .setup, snapshot: snap)
            }
        }
    }

    private func concurrencySection(_ snap: ToolrollClient.ProjectSettingsSnapshot) -> some View {
        Section("Parallel builds") {
            if snap.concurrency != nil {
                HStack {
                    Stepper(value: $concurrency, in: 1...8) {
                        Text("\(concurrency) \(concurrency == 1 ? "build" : "builds") at once")
                    }
                    Button("Save") {
                        save(.concurrency, snap: snap)
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
            } else {
                Text("Unavailable").foregroundStyle(.secondary)
            }
        }
    }

    private func settingsSection<Content: View>(
        title: String,
        badge: String?,
        subtitle: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        Section {
            Text(subtitle).font(.callout).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            content()
        } header: {
            HStack {
                Text(title)
                Spacer()
                if let badge { Text(badge).font(.callout).foregroundStyle(.secondary) }
            }
        }
    }

    private var standingDirectionsSection: some View {
        let activeCount = store.standingDirections.filter { $0.enabled }.count
        return settingsSection(
            title: "Standing directions",
            badge: activeCount == 0 ? "None" : "\(activeCount) active",
            subtitle: "These rules apply to Lead chat and every plan, build, and review."
        ) {
            VStack(alignment: .leading, spacing: 10) {
                Picker("Applies to", selection: $newDirectionScope) {
                    if store.directionScopes.isEmpty { Text("No projects available").tag("") }
                    ForEach(store.directionScopes, id: \.self) { scope in
                        Text(scope == "global" ? "All projects" : scope).tag(scope)
                    }
                }
                .disabled(isSavingDirection || store.directionScopes.isEmpty)

                HStack(spacing: 8) {
                    TextField("Add a standing direction…", text: $newDirectionText)
                        .accessibilityLabel("New standing direction")
                        .toolrollField()
                        .font(DesignTokens.typeCallout)
                        .onSubmit {
                            addDirection(from: store.sender)
                        }

                    Button("Add") {
                        addDirection(from: store.sender)
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(isSavingDirection || newDirectionScope.isEmpty || newDirectionText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                if store.standingDirections.isEmpty {
                    Text("No standing directions yet.")
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.muted)
                } else {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(store.standingDirections.enumerated()), id: \.element.id) { index, dir in
                            if index > 0 {
                                HairlineDivider()
                            }
                            standingDirectionRow(dir)
                        }
                    }
                    if !store.changesDirectionsHere {
                        Button("Change in browser…") { store.openInBrowser(path: "/settings/agents#standing-directions") }
                            .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    }
                }
            }
        }
    }

    private func standingDirectionRow(_ dir: ToolrollClient.StandingDirectionDTO) -> some View {
        HStack(alignment: .center, spacing: 8) {
            if store.changesDirectionsHere {
                Toggle(isOn: Binding(
                    get: { dir.enabled },
                    set: { _ in Task { [sender = store.sender] in await toggleDirection(dir, from: sender) } }
                )) {
                    Text(dir.text)
                }
                .toggleStyle(.switch)
                .controlSize(.mini)
                .labelsHidden()
                .accessibilityLabel(dir.text)
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(dir.text)
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(dir.enabled ? ToolrollPalette.ink : ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    Text(dir.scope == "global" ? "Global" : dir.scope)
                        .font(DesignTokens.typeCaption.weight(.medium))
                        .foregroundStyle(ToolrollPalette.tint)
                    if !store.changesDirectionsHere {
                        Text(dir.enabled ? "· On" : "· Off")
                            .font(DesignTokens.typeCaption)
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    Text(store.asksWhoWrote(dir) ? (dir.enabled ? "" : "· Saved before Toolroll kept who added it") : dir.by == "program" ? "· Saved by a program" : dir.source == "lead" ? "· Saved by Lead" : "· Saved by you")
                        .font(DesignTokens.typeCaption)
                        .foregroundStyle(ToolrollPalette.muted)
                }
                if store.changesDirectionsHere, directionEdit?.id == dir.id || (dir.enabled && store.asksWhoWrote(dir)) { unknownDirection(dir) }
            }

            Spacer(minLength: 8)

            if store.changesDirectionsHere {
                Button {
                    Task { [sender = store.sender] in await deleteDirection(dir, from: sender) }
                } label: {
                    Image(systemName: "trash")
                        .font(DesignTokens.typeFootnote)
                        .foregroundStyle(ToolrollPalette.danger)
                        .frame(width: 22, height: 22)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Delete standing direction: \(dir.text)")
                .help("Delete standing direction")
            }
        }
        .padding(.vertical, 8)
    }

    @ViewBuilder private func unknownDirection(_ dir: ToolrollClient.StandingDirectionDTO) -> some View {
        if let edit = directionEdit, edit.id == dir.id {
            TextField("Direction", text: Binding(get: { edit.text }, set: { directionEdit = (edit.id, $0, edit.saw) }), axis: .vertical)
            HStack(spacing: 8) {
                Button("Save") { keepDirection(dir, text: edit.text, saw: edit.saw, from: store.sender) }
                    .disabled(edit.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button("Cancel") { directionEdit = nil }
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))
        } else {
            Text("Saved before Toolroll kept who added it. Check that it’s yours.")
                .font(DesignTokens.typeCaption)
                .foregroundStyle(ToolrollPalette.muted)
            HStack(spacing: 8) {
                Button("Keep") { keepDirection(dir, text: nil, saw: dir.digest, from: store.sender) }
                Button("Edit") { directionEdit = (dir.id, dir.text, dir.digest) }
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))
        }
    }

    private func keepDirection(_ dir: ToolrollClient.StandingDirectionDTO, text: String?, saw: String?, from sender: Sender) {
        Task {
            let res = await store.keepStandingDirection(dir, text: text, saw: saw, from: sender)
            if res.ok {
                if text != nil { directionEdit = nil }
                return
            }
            if let edit = directionEdit, edit.id == dir.id, let now = store.standingDirections.first(where: { $0.id == dir.id }) {
                directionEdit = (edit.id, edit.text, now.digest)
            }
            feedback = (true, res.message)
        }
    }

    private func addDirection(from sender: Sender) {
        let trimmed = newDirectionText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isSavingDirection, !trimmed.isEmpty else { return }
        guard store.directionScopes.contains(newDirectionScope) else {
            feedback = (true, "Choose an available project.")
            return
        }
        if trimmed.count > 500 {
            feedback = (true, "Keep each standing direction to 500 characters or fewer.")
            return
        }
        isSavingDirection = true
        let scope = newDirectionScope
        Task {
            defer { isSavingDirection = false }
            let res = await store.addStandingDirection(scope: scope, text: trimmed, from: sender)
            feedback = (!res.ok, res.message)
            if res.ok && newDirectionText.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed { newDirectionText = "" }
        }
    }

    private func toggleDirection(_ dir: ToolrollClient.StandingDirectionDTO, from sender: Sender) async {
        let res = await store.toggleStandingDirection(dir, from: sender)
        if !res.ok {
            feedback = (true, res.message)
        }
    }

    private func deleteDirection(_ dir: ToolrollClient.StandingDirectionDTO, from sender: Sender) async {
        let res = await store.removeStandingDirection(dir, from: sender)
        feedback = (!res.ok, res.message)
    }

    private func draft(for snap: ToolrollClient.ProjectSettingsSnapshot) -> Edits {
        let network = (networkOpen, networkLocalAny, networkHosts)
        return Edits(
            command: setupCommand == snap.suggestedSetupCommand ? nil : setupCommand,
            network: network == (snap.networkOpen, snap.networkLocalAny, snap.networkHosts) ? nil : network,
            limit: concurrency == snap.concurrency ? nil : concurrency
        )
    }

    private func loadSettings(_ refresh: Refresh) async {
        guard !Task.isCancelled, let repoPath = activeRepoPath else { return }
        let pressed = store.pressed, session = store.pageSessionID, sender = store.sender
        isLoading = true
        let result = await store.loadProjectSettings(repoPath: repoPath)
        guard !Task.isCancelled, store.isCurrent(pressed), store.still(sender) != nil, session == store.pageSessionID,
              activeRepoPath == repoPath else { return }
        isLoading = false
        guard let snap = result, snap.repoPath == repoPath else {
            failedRefresh = refresh
            return
        }
        failedRefresh = nil
        let pending = snapshot.map { draft(for: $0) } ?? edits.removeValue(forKey: repoPath)
        if refresh == .project { setupCommand = pending?.command ?? snap.suggestedSetupCommand }
        if refresh != .network, let network = pending?.network {
            (networkOpen, networkLocalAny, networkHosts) = network
        } else {
            networkLocalAny = snap.networkLocalAny
            networkOpen = snap.networkOpen
            networkHosts = snap.networkHosts
        }
        concurrency = (refresh == .concurrency ? nil : pending?.limit) ?? snap.concurrency ?? 1
        snapshot = snap
    }

    private enum Change: Equatable { case commands(CommandChoice), network, setup, concurrency }

    private func approvalRow(_ title: String, password: Binding<String>, action: Change,
                             snapshot: ToolrollClient.ProjectSettingsSnapshot) -> some View {
        let missing = action == .setup && setupCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            HStack {
                SecureField("Toolroll password", text: password)
                    .toolrollField()
                    .onSubmit {
                        guard !missing, !password.wrappedValue.isEmpty else { return }
                        save(action, snap: snapshot, password: password.wrappedValue)
                    }
                ForgotPasswordLink()
            }
            HStack {
                Button(title) { save(action, snap: snapshot, password: password.wrappedValue) }
                    .disabled(password.wrappedValue.isEmpty || missing)
                if store.isTouchIDEnabled {
                    Button("\(title) with \(store.touchIDLabel)") {
                        save(action, snap: snapshot, unlock: title)
                    }
                    .disabled(missing)
                }
            }
        }
    }

    private func save(_ action: Change, snap: ToolrollClient.ProjectSettingsSnapshot,
                      password: String = "", unlock: String? = nil) {
        guard !saving, !isLoading, failedRefresh == nil, snap == snapshot, store.projectSettingsSnapshot == snap,
              snap.repoPath == activeRepoPath, store.client != nil else { return }
        let sender = store.sender, pressed = store.pressed, session = store.pageSessionID
        let hosts = networkHosts, local = networkLocalAny, open = networkOpen
        let command = setupCommand, limit = concurrency, setupModel = store.worktreeSetupModel
        let project = selectedProjectName
        saving = true
        clearPasswords()
        saveTask = Task {
            defer { saving = false; saveTask = nil }
            guard !Task.isCancelled else { return }
            var typed = password
            if let unlock {
                guard store.isCurrent(pressed), store.still(sender) != nil, session == store.pageSessionID,
                      let value = await store.unlockPasswordWithTouchID(reason: "\(unlock) for \(project)") else { return }
                typed = value
            }
            guard !Task.isCancelled, store.isCurrent(pressed), store.still(sender) != nil, session == store.pageSessionID,
                  !isLoading, failedRefresh == nil, activeRepoPath == snap.repoPath, selectedProjectName == project,
                  snapshot == snap, store.projectSettingsSnapshot == snap,
                  action != .network || (open, local, hosts) == (networkOpen, networkLocalAny, networkHosts),
                  action != .setup || (command == setupCommand && store.worktreeSetupModel == setupModel),
                  action != .concurrency || limit == concurrency else {
                feedback = (true, "Settings changed. Review them and try again.")
                return
            }
            let result: (ok: Bool, message: String)
            switch action {
            case .commands(let choice):
                let inherit = choice == .useDefault
                result = await store.updateProjectLiveCommands(
                    repoPath: snap.repoPath, show: choice.shown(defaultOn: snap.commandDefaultOn), inherit: inherit,
                    nonce: inherit ? snap.commandResetNonce : snap.liveViewNonce, password: typed, from: sender)
            case .network:
                result = await store.updateProjectNetwork(repoPath: snap.repoPath, open: open, localAny: local,
                                                          hosts: hosts, password: typed, from: sender)
            case .setup:
                let reply = await store.approveProjectWorktreeSetup(repoPath: snap.repoPath, command: command,
                                                                    password: typed, on: pressed)
                result = (reply.problem == nil, reply.problem ?? "Approved worktree setup.")
            case .concurrency:
                result = await store.updateProjectConcurrency(repoPath: snap.repoPath, concurrency: limit, from: sender)
            }
            guard !Task.isCancelled, store.isCurrent(pressed), store.still(sender) != nil, session == store.pageSessionID,
                  activeRepoPath == snap.repoPath, snapshot == snap else { return }
            feedback = (!result.ok, result.message)
            switch action {
            case .commands: await loadSettings(.permissions)
            case .network: if result.ok { await loadSettings(.network) }
            case .concurrency: if result.ok { await loadSettings(.concurrency) }
            case .setup: break
            }
        }
    }
}
