import AppKit
import SwiftUI
import ToolrollCore

public struct ProjectSettingsSheet: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.dismiss) private var dismiss

    @State private var selectedProjectName: String = ""
    @State private var isLoading: Bool = false
    @State private var feedback: (isError: Bool, text: String)? = nil

    @State private var liveViewPassword: String = ""

    @State private var setupCommand: String = ""
    @State private var setupPassword: String = ""

    @State private var networkLocalAny: Bool = false
    @State private var networkOpen: Bool = false
    @State private var networkHosts: String = ""
    @State private var networkPassword: String = ""

    @State private var concurrency: Int = 1

    @State private var touchIDPasswordDraft: String = ""
    @State private var newDirectionScope: String = "global"
    @State private var newDirectionText: String = ""
    @State private var isSavingDirection: Bool = false

    public init(store: WorkbenchStore) {
        self.store = store
    }

    private var activeRepoPath: String? {
        guard !store.activeProfile.isDemo else { return nil }
        return store.localFolderPath(for: selectedProjectName)
            ?? store.terminalsResponse?.projects.first(where: {
                $0.name.caseInsensitiveCompare(selectedProjectName) == .orderedSame
            })?.path
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Text("Settings").font(.title2.weight(.semibold))

                if !store.allProjects.isEmpty {
                    Menu {
                        ForEach(store.allProjects, id: \.self) { proj in
                            Button {
                                selectedProjectName = proj
                                Task { await loadSettings() }
                            } label: {
                                HStack {
                                    Text(proj)
                                    if proj == selectedProjectName { Image(systemName: "checkmark") }
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(selectedProjectName.isEmpty ? "Select project" : selectedProjectName)
                                .font(.system(size: 11.5, weight: .medium))
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.system(size: 8.5, weight: .semibold))
                        }
                        .foregroundStyle(ToolrollPalette.ink)
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                }

                Spacer()

                if isLoading {
                    ProgressView().controlSize(.small)
                }

                Button {
                    store.isProjectSettingsOpen = false
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                        .frame(width: 22, height: 22)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 14)

            HairlineDivider()

            if let fb = feedback {
                HStack(spacing: 8) {
                    StatusGlyph(tone: fb.isError ? .failed : .finished)
                    Text(fb.text)
                        .font(.system(size: 12))
                        .foregroundStyle(fb.isError ? ToolrollPalette.danger : ToolrollPalette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button {
                        feedback = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 18)
                .padding(.vertical, 9)
                .background(ToolrollPalette.raised)
                HairlineDivider()
            }

            WorkspaceForm {
                AgentsSection(store: store)
                if store.activeProfile.isDemo {
                    Text("Connect a workspace to change project settings.").foregroundStyle(.secondary)
                } else {
                    if let snap = store.projectSettingsSnapshot, snap.repoPath == activeRepoPath, !isLoading {
                        if let turbo = snap.turbo {
                            ProjectTurboSection(store: store, snapshot: snap, settings: turbo) { issue, message in
                                feedback = (issue, message)
                                _ = await store.loadProjectSettings(repoPath: snap.repoPath)
                            }
                            .id(snap.repoPath + "#\(turbo.version)")
                        } else {
                            Button("Turbo mode in web settings…") {
                                let query = ToolrollClient.formEncoded([("repo", snap.repoPath)])
                                store.openInBrowser(path: "/settings/project?\(query)#turbo")
                            }
                            .buttonStyle(.link)
                        }
                        liveViewSection(snap)
                        networkSection(snap)
                        worktreeSetupSection(snap)
                        concurrencySection(snap)
                    } else if isLoading {
                        ProgressView("Loading settings…").controlSize(.small)
                    } else {
                        Text("Select a connected project to manage its settings.").foregroundStyle(.secondary)
                    }
                    standingDirectionsSection
                    if !store.usesSavedLogin { touchIDSection }
                    backgroundServiceSection
                }
            }
        }
        .frame(width: 580, height: 570)
        .background(ToolrollPalette.paper)
        .onAppear {
            selectedProjectName = store.projectSettingsTargetName
                ?? store.selectedRow?.project
                ?? store.activeProject
                ?? store.selectedProject
                ?? store.allProjects.first
                ?? ""
            guard !store.activeProfile.isDemo else { return }
            store.refreshTouchIDState()
            Task {
                await loadSettings()
                await store.loadStandingDirections()
                await store.refreshBackgroundServiceStatus()
            }
        }
    }

    private func liveViewSection(_ snap: ToolrollClient.ProjectSettingsSnapshot) -> some View {
        settingsSection(
            title: "Live shell commands",
            badge: snap.liveCommandsShown ? "Commands shown" : "Commands hidden",
            subtitle: snap.liveCommandsShown
                ? "Shell commands and stdout appear in Agent Activity from the next run."
                : "Shell commands are hidden by default so secrets aren't logged. Turn this on to see exact commands and output on future runs."
        ) {
            if snap.liveCommandsShown {
                HStack {
                    Button("Hide Commands") {
                        Task { [sender = store.sender] in await toggleLiveCommands(snap: snap, show: false, from: sender) }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    Spacer()
                }
            } else {
                HStack(spacing: 8) {
                    SecureField("Toolroll password to enable…", text: $liveViewPassword)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 5))
                        .onSubmit {
                            guard !liveViewPassword.isEmpty else { return }
                            Task { [sender = store.sender] in await toggleLiveCommands(snap: snap, show: true, from: sender) }
                        }
                    ForgotPasswordLink()

                    if store.isTouchIDEnabled {
                        Button {
                            Task { [sender = store.sender] in await toggleLiveCommandsWithTouchID(snap: snap, show: true, from: sender) }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: store.touchIDSystemImage).font(.system(size: 11))
                                Text("Confirm with \(store.touchIDLabel)").fixedSize()
                            }
                        }
                        .buttonStyle(KitButtonStyle(.primary, compact: true))
                    }

                    Button("Show Commands") {
                        Task { [sender = store.sender] in await toggleLiveCommands(snap: snap, show: true, from: sender) }
                    }
                    .buttonStyle(KitButtonStyle(store.isTouchIDEnabled ? .ghost : .primary, compact: true))
                    .disabled(liveViewPassword.isEmpty)
                }
            }
        }
    }

    private func networkSection(_ snap: ToolrollClient.ProjectSettingsSnapshot) -> some View {
        settingsSection(
            title: "Network & Local Services",
            badge: snap.networkLocalAny ? "Localhost allowed" : "Localhost blocked",
            subtitle: "Allowing local services lets Vite/Nitro prerendering and local test servers bind localhost ports on Mac. Applies to newly scoped tasks."
        ) {
            VStack(alignment: .leading, spacing: 10) {
                Toggle(isOn: $networkLocalAny) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Allow this Mac's local services (localhost / ::1)")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(ToolrollPalette.ink)
                        Text("Required for prerender servers (`vite build`) and local test servers.")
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
                        Text("Off = agent provider + package registries + extra hosts below.")
                            .font(.system(size: 11))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                }
                .toggleStyle(.switch)
                .controlSize(.small)

                if !networkOpen {
                    TextField("Extra allowed hosts (comma or space separated, e.g. api.stripe.com)", text: $networkHosts)
                        .textFieldStyle(.plain)
                        .font(.system(size: 11.5))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 5))
                }

                HStack(spacing: 8) {
                    SecureField("Toolroll password to save network…", text: $networkPassword)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 5))
                        .onSubmit {
                            guard !networkPassword.isEmpty else { return }
                            Task { [sender = store.sender] in await saveNetwork(snap: snap, from: sender) }
                        }
                    ForgotPasswordLink()

                    if store.isTouchIDEnabled {
                        Button {
                            Task { [sender = store.sender] in await saveNetworkWithTouchID(snap: snap, from: sender) }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: store.touchIDSystemImage).font(.system(size: 11))
                                Text("Confirm with \(store.touchIDLabel)").fixedSize()
                            }
                        }
                        .buttonStyle(KitButtonStyle(.primary, compact: true))
                    }

                    Button("Save Network") {
                        Task { [sender = store.sender] in await saveNetwork(snap: snap, from: sender) }
                    }
                    .buttonStyle(KitButtonStyle(store.isTouchIDEnabled ? .ghost : .primary, compact: true))
                    .disabled(networkPassword.isEmpty)
                }
            }
        }
    }

    private func worktreeSetupSection(_ snap: ToolrollClient.ProjectSettingsSnapshot) -> some View {
        settingsSection(
            title: "Worktree Setup",
            badge: nil,
            subtitle: "Runs once in each new worktree before offline agents start."
        ) {
            VStack(alignment: .leading, spacing: 8) {
                TextField("e.g. pnpm install --frozen-lockfile", text: $setupCommand)
                    .textFieldStyle(.plain)
                    .font(.system(size: 11.5, design: .monospaced))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 6)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 5))

                HStack(spacing: 8) {
                    SecureField("Toolroll password to approve setup…", text: $setupPassword)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 5))
                        .onSubmit {
                            guard !setupCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !setupPassword.isEmpty else { return }
                            store.act { await saveSetup(snap: snap) }
                        }
                    ForgotPasswordLink()

                    if store.isTouchIDEnabled {
                        Button {
                            store.act { await saveSetupWithTouchID(snap: snap) }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: store.touchIDSystemImage).font(.system(size: 11))
                                Text("Confirm with \(store.touchIDLabel)").fixedSize()
                            }
                        }
                        .buttonStyle(KitButtonStyle(.primary, compact: true))
                        .disabled(setupCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }

                    Button("Approve Setup") {
                        store.act { await saveSetup(snap: snap) }
                    }
                    .buttonStyle(KitButtonStyle(store.isTouchIDEnabled ? .ghost : .primary, compact: true))
                    .disabled(setupCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || setupPassword.isEmpty)
                }
            }
        }
    }

    private func concurrencySection(_ snap: ToolrollClient.ProjectSettingsSnapshot) -> some View {
        settingsSection(
            title: "Parallel Builds",
            badge: "Up to \(concurrency)",
            subtitle: "How many agent builds can run simultaneously in this project."
        ) {
            HStack(spacing: 10) {
                Stepper(value: $concurrency, in: 1...8) {
                    Text("\(concurrency) \(concurrency == 1 ? "build" : "builds") at once")
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.ink)
                }
                Spacer()
                Button("Save") {
                    Task { [sender = store.sender] in await saveConcurrency(snap: snap, from: sender) }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
        }
    }

    private var touchIDSection: some View {
        settingsSection(
            title: "\(store.touchIDLabel) Approvals",
            badge: store.isTouchIDEnabled ? "Enabled" : "Off",
            subtitle: "Store your Toolroll password in macOS Keychain behind \(store.touchIDLabel) so approving plans, settings, and agent requests takes one tap. Never bypasses server authentication."
        ) {
            if !store.isTouchIDAvailable {
                Text("Touch ID or Mac device-owner authentication is unavailable on this Mac.")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
            } else if store.isTouchIDEnabled {
                HStack(spacing: 8) {
                    Image(systemName: store.touchIDSystemImage)
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.success)
                    Text("Ready for 1-tap \(store.touchIDLabel) approvals across tasks, settings, and agent requests.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.ink)
                    Spacer()
                    Button("Disable") {
                        store.disableTouchID()
                        feedback = (false, "\(store.touchIDLabel) disabled and removed from Keychain.")
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
            } else {
                HStack(spacing: 8) {
                    SecureField("Enter Toolroll password once to enable \(store.touchIDLabel)…", text: $touchIDPasswordDraft)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 5))
                        .onSubmit {
                            enableTouchIDFromDraft()
                        }
                    ForgotPasswordLink()
                    Button("Enable \(store.touchIDLabel)") {
                        enableTouchIDFromDraft()
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(touchIDPasswordDraft.isEmpty)
                }
            }
        }
    }

    private var backgroundServiceSection: some View {
        let status = store.backgroundServiceStatus
        let isOn = status?.enabled ?? false
        return settingsSection(
            title: "Background Service (Start at Login)",
            badge: isOn ? "Starts at login" : "Manual",
            subtitle: status?.detail ?? "Keep Toolroll running quietly in the background (`toolroll background on`) so Claude Code, Codex, and Toolroll.app can always reach it without running `toolroll up` manually."
        ) {
            HStack(spacing: 10) {
                if store.isUpdatingBackgroundService {
                    ProgressView().controlSize(.small)
                }
                Spacer()
                Button(isOn ? "Turn Off Login Item" : "Enable Background Service") {
                    Task {
                        let res = await store.setBackgroundServiceEnabled(!isOn)
                        feedback = (!res.ok, res.message)
                    }
                }
                .buttonStyle(KitButtonStyle(isOn ? .ghost : .primary, compact: true))
                .disabled(store.isUpdatingBackgroundService)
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
                HStack(spacing: 8) {
                    Menu {
                        Button {
                            newDirectionScope = "global"
                        } label: {
                            HStack {
                                Text("Global (all projects)")
                                if newDirectionScope == "global" { Image(systemName: "checkmark") }
                            }
                        }
                        ForEach(store.allProjects, id: \.self) { proj in
                            Button {
                                newDirectionScope = proj
                            } label: {
                                HStack {
                                    Text(proj)
                                    if newDirectionScope == proj { Image(systemName: "checkmark") }
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(newDirectionScope == "global" ? "Global" : newDirectionScope)
                                .font(.system(size: 11.5, weight: .medium))
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.system(size: 8.5, weight: .semibold))
                        }
                        .foregroundStyle(ToolrollPalette.ink)
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .padding(.horizontal, 9)
                    .frame(height: 26)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 5))

                    TextField("Add a standing rule (max 500 chars)…", text: $newDirectionText)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 5))
                        .onSubmit {
                            addDirection(from: store.sender)
                        }

                    Button("Add") {
                        addDirection(from: store.sender)
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(isSavingDirection || newDirectionText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }

                if store.standingDirections.isEmpty {
                    Text("No standing directions yet. Add one above or tell Lead \"Always remember: ...\" in chat.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                } else {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(store.standingDirections, id: \.id) { (dir: ToolrollClient.StandingDirectionDTO) in
                            standingDirectionRow(dir)
                        }
                    }
                }
            }
        }
    }

    private func standingDirectionRow(_ dir: ToolrollClient.StandingDirectionDTO) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Toggle(isOn: Binding(
                get: { dir.enabled },
                set: { _ in Task { [sender = store.sender] in await toggleDirection(dir, from: sender) } }
            )) {
                EmptyView()
            }
            .toggleStyle(.switch)
            .controlSize(.mini)
            .labelsHidden()

            VStack(alignment: .leading, spacing: 2) {
                Text(dir.text)
                    .font(.system(size: 12))
                    .foregroundStyle(dir.enabled ? ToolrollPalette.ink : ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    Text(dir.scope == "global" ? "Global" : dir.scope)
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(ToolrollPalette.tint)
                    Text(dir.source == "lead" ? "· Saved by Lead" : "· Saved by you")
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }

            Spacer(minLength: 8)

            Button {
                Task { [sender = store.sender] in await deleteDirection(dir, from: sender) }
            } label: {
                Image(systemName: "trash")
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.danger)
                    .frame(width: 22, height: 22)
            }
            .buttonStyle(.plain)
            .help("Delete standing direction")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6))
    }

    private func addDirection(from sender: Sender) {
        let trimmed = newDirectionText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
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
            if res.ok { newDirectionText = "" }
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

    private func loadSettings() async {
        guard let repoPath = activeRepoPath else { return }
        isLoading = true
        defer { isLoading = false }
        if let snap = await store.loadProjectSettings(repoPath: repoPath) {
            networkLocalAny = snap.networkLocalAny
            networkOpen = snap.networkOpen
            networkHosts = snap.networkHosts
            concurrency = snap.concurrency
            if setupCommand.isEmpty {
                setupCommand = snap.suggestedSetupCommand
            }
        }
    }

    private func enableTouchIDFromDraft() {
        let pw = touchIDPasswordDraft
        touchIDPasswordDraft = ""
        guard !pw.isEmpty else { return }
        let res = store.enableTouchID(password: pw)
        feedback = (!res.ok, res.message)
    }

    private func toggleLiveCommands(snap: ToolrollClient.ProjectSettingsSnapshot, show: Bool, from sender: Sender, passwordOverride: String? = nil) async {
        let pw = passwordOverride ?? liveViewPassword
        if passwordOverride == nil { liveViewPassword = "" }
        isLoading = true
        defer { isLoading = false }
        let res = await store.updateProjectLiveCommands(
            repoPath: snap.repoPath,
            show: show,
            nonce: snap.liveViewNonce,
            password: pw,
            from: sender
        )
        feedback = (res.ok == false, res.message)
        if res.ok {
            await loadSettings()
        }
    }

    private func toggleLiveCommandsWithTouchID(snap: ToolrollClient.ProjectSettingsSnapshot, show: Bool, from sender: Sender) async {
        guard store.still(sender) != nil, let pw = await store.unlockPasswordWithTouchID(
            reason: "\(show ? "Show" : "Hide") live shell commands for \(selectedProjectName)"
        ) else { return }
        await toggleLiveCommands(snap: snap, show: show, from: sender, passwordOverride: pw)
    }

    private func saveNetwork(snap: ToolrollClient.ProjectSettingsSnapshot, from sender: Sender, passwordOverride: String? = nil) async {
        let pw = passwordOverride ?? networkPassword
        if passwordOverride == nil { networkPassword = "" }
        isLoading = true
        defer { isLoading = false }
        let res = await store.updateProjectNetwork(
            repoPath: snap.repoPath,
            open: networkOpen,
            localAny: networkLocalAny,
            hosts: networkHosts,
            password: pw,
            from: sender
        )
        feedback = (res.ok == false, res.message)
        if res.ok {
            await loadSettings()
        }
    }

    private func saveNetworkWithTouchID(snap: ToolrollClient.ProjectSettingsSnapshot, from sender: Sender) async {
        guard store.still(sender) != nil, let pw = await store.unlockPasswordWithTouchID(
            reason: "Save network & local services settings for \(selectedProjectName)"
        ) else { return }
        await saveNetwork(snap: snap, from: sender, passwordOverride: pw)
    }

    private func saveSetup(snap: ToolrollClient.ProjectSettingsSnapshot, passwordOverride: String? = nil) async {
        let pw = passwordOverride ?? setupPassword
        if passwordOverride == nil { setupPassword = "" }
        isLoading = true
        defer { isLoading = false }
        let ok = await store.approveProjectWorktreeSetup(
            repoPath: snap.repoPath,
            command: setupCommand,
            password: pw
        )
        feedback = (!ok, store.notice?.message ?? (ok ? "Saved worktree setup." : "Could not approve setup."))
    }

    private func saveSetupWithTouchID(snap: ToolrollClient.ProjectSettingsSnapshot) async {
        guard let pw = await store.unlockPasswordWithTouchID(
            reason: "Approve worktree setup command for \(selectedProjectName)"
        ) else { return }
        await saveSetup(snap: snap, passwordOverride: pw)
    }

    private func saveConcurrency(snap: ToolrollClient.ProjectSettingsSnapshot, from sender: Sender) async {
        isLoading = true
        defer { isLoading = false }
        let res = await store.updateProjectConcurrency(repoPath: snap.repoPath, concurrency: concurrency, from: sender)
        feedback = (res.ok == false, res.message)
        if res.ok {
            await loadSettings()
        }
    }
}
