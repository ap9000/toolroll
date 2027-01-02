import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.FastApprovals
import enum ToolrollShared.CommandChoice
import struct ToolrollShared.NotificationChannelSettings
import enum ToolrollShared.WorkStatusKind

enum SettingsPane: String, CaseIterable {
    case general
    case projects
    case agents
    case computers = "connection"
    case integrations
    case approvals
    case notifications
    case phone
    case keyboard
    case appearance
    case terminal
    case about

    static let connection: SettingsPane = .computers

    var title: String {
        switch self {
        case .general: "General"
        case .projects: "Projects"
        case .agents: "Agents and models"
        case .computers: "Computers"
        case .integrations: "Integrations"
        case .approvals: "Approvals"
        case .notifications: "Notifications"
        case .phone: "Phone"
        case .keyboard: "Keyboard"
        case .appearance: "Appearance"
        case .terminal: "Terminal"
        case .about: "About"
        }
    }

    var symbol: String {
        switch self {
        case .general: Vocabulary.Symbols.general
        case .projects: Vocabulary.Symbols.projects
        case .agents: Vocabulary.Symbols.agents
        case .computers: Vocabulary.Symbols.computers
        case .integrations: "puzzlepiece.extension.fill"
        case .approvals: Vocabulary.Symbols.approvals
        case .notifications: Vocabulary.Symbols.notifications
        case .phone: "iphone"
        case .keyboard: "keyboard"
        case .appearance: Vocabulary.Symbols.appearance
        case .terminal: "terminal"
        case .about: Vocabulary.Symbols.info
        }
    }

}

extension WorkbenchStore {
    var agentsHelp: String {
        let key = alternative(.agents)
        let shortcut = key.isEmpty ? "⌘" + CommandKey.agents.definition.key : "⌃⌘" + key
        return "Agents (\(shortcut))"
    }

    func toggleAgents() {
        ToolrollWindowCoordinator.shared.showMainWindow()
        isSetupOpen = false
        if workspaceMode == .fleet { workspaceMode = .workbench } else { openLiveFleet() }
    }

    func selectSettingsPane(_ pane: SettingsPane) {
        notifier.discardTap()
        settingsPane = pane
    }

    func showSettings(_ pane: SettingsPane) {
        selectSettingsPane(pane)
        ToolrollWindowCoordinator.shared.openSettingsWindow?()
    }

    func showWorkspacePairing() {
        showSettings(.connection)
        isPairSheetOpen = true
    }

    func showPhonePairing() {
        showSettings(.phone)
        isPhonePairSheetOpen = isLocalSession && !activeProfile.isDemo && client != nil
    }

    func showChatIntegration() {
        showSettings(.integrations)
        isPhonePairSheetOpen = true
    }
}

struct WorkbenchSettings: View {
    @State private var leadDefaults = false
    @Bindable var store: WorkbenchStore
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    var body: some View {
        let appearance = WorkspaceThemeEngine.shared.appearance.value
        NavigationSplitView {
            List(selection: Binding<SettingsPane?>(
                get: { store.settingsPane },
                set: { if let pane = $0 { store.selectSettingsPane(pane) } }
            )) {
                ForEach(SettingsPane.allCases, id: \.self) { pane in
                    sidebarRow(title: pane.title, symbol: pane.symbol)
                        .tag(pane)
                }
                if !store.activeProfile.isDemo && store.client != nil {
                    Section {
                        Button {
                            store.openInBrowser(path: "/settings/access")
                        } label: {
                            HStack(spacing: DesignTokens.spaceSm) {
                                sidebarTile(symbol: "person.2.fill")
                                Text("People")
                                    .font(DesignTokens.typeBody)
                                    .foregroundStyle(ToolrollPalette.isThemed ? ToolrollPalette.ink : .primary)
                                Spacer(minLength: 4)
                                Image(systemName: "arrow.up.forward")
                                    .font(DesignTokens.typeCaption)
                                    .foregroundStyle(.secondary)
                                    .accessibilityHidden(true)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("People, opens in browser")
                    }
                }
            }
            .listStyle(.sidebar)
            .workspaceList()
            .navigationSplitViewColumnWidth(min: 204, ideal: 220, max: 268)
            .toolbar(removing: .sidebarToggle)
        } detail: {
            detail
                .frame(minWidth: 460)
                .workspaceBackground()
                .navigationTitle(store.settingsPane.title)
        }
        .frame(minWidth: 680, idealWidth: 800, minHeight: 480, idealHeight: 620)
        .preferredColorScheme(WorkspaceThemeEngine.shared.preferredColorScheme)
        .environment(\.toolrollInterface, appearance.style(reduced: reduceTransparency))
        .tint(appearance.palette.accent(appearance.accentChoice))
        .sheet(isPresented: $store.isPairSheetOpen) {
            PairWorkspaceSheet(store: store).id(store.client.map(ObjectIdentifier.init))
        }
        .sheet(isPresented: $store.isPhonePairSheetOpen) {
            if store.settingsPane == .phone {
                if let client = store.client, store.isLocalSession, !store.activeProfile.isDemo {
                    PhoneQRSheet(store: store, client: client, generation: store.terminalStore.sessionGeneration)
                        .id(ObjectIdentifier(client))
                }
            } else {
                PhonePairSheet(store: store)
                    .id(store.client.map(ObjectIdentifier.init))
            }
        }
        .workspaceTheme()
    }

    private func sidebarTile(symbol: String) -> some View {
        Image(systemName: symbol)
            .font(DesignTokens.typeHeadline)
            .foregroundStyle(.primary)
            .frame(width: 24, height: 24)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .accessibilityHidden(true)
    }

    private func sidebarRow(title: String, symbol: String) -> some View {
        HStack(spacing: DesignTokens.spaceSm) {
            sidebarTile(symbol: symbol)
            Text(title)
                .font(DesignTokens.typeBody)
                .foregroundStyle(ToolrollPalette.isThemed ? ToolrollPalette.ink : .primary)
        }
    }

    @ViewBuilder private var detail: some View {
        switch store.settingsPane {
        case .general:
            general
        case .projects:
            ProjectSettingsContent(store: store).id(store.client.map(ObjectIdentifier.init))
        case .agents:
            WorkspaceForm {
                Section("Lead") {
                    Button("Default setup") { leadDefaults = true }
                        .sheet(isPresented: $leadDefaults) { LeadSetupSettings(source: store.taskSource).id(store.accountMark) }
                }
                ToolDiagnosticsSection(store.agentsRead.toolDiagnostics)
                SetupRefusal(store: store)
                SetupSections(store: store, showProjects: false)
                    .id(store.client.map(ObjectIdentifier.init))
                if !store.activeProfile.isDemo {
                    Section {
                        Button("Rescan") { Task { await store.refreshSetupState() } }
                    }
                }
            }
            .task(id: store.client.map(ObjectIdentifier.init)) { await store.refreshSetupState() }
        case .computers:
            computers
        case .integrations:
            integrations
        case .approvals:
            approvals
        case .notifications:
            notificationsForm
        case .phone:
            if let client = store.client, !store.activeProfile.isDemo {
                PhoneAccessSettings(store: store, client: client).id(ObjectIdentifier(client))
            } else {
                Text("Sign in on this Mac to manage phone access.")
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        case .keyboard:
            KeyboardSettings(store: store)
        case .appearance:
            AppearanceSettings(store: store)
        case .terminal:
            TerminalSettingsView(store: store)
        case .about:
            AboutUpdateView(client: store.activeProfile.isDemo ? nil : store.client) {
                store.openInBrowser(path: "/settings/updates")
            }
        }
    }

    private var notificationsForm: some View {
        WorkspaceForm {
            Section("Notifications") {
                Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 10) {
                    GridRow {
                        Text("State")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Text("List badge")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .gridColumnAlignment(.center)
                        Text("Notification")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .gridColumnAlignment(.center)
                        Text("Dock badge")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .gridColumnAlignment(.center)
                        Text("Sound")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                            .gridColumnAlignment(.center)
                    }
                    ForEach(WorkStatusKind.allCases) { kind in
                        Divider().gridCellUnsizedAxes(.horizontal)
                        GridRow {
                            HStack(spacing: 8) {
                                StatusGlyph(state: kind, animate: false)
                                Text(kind.title)
                                    .font(.body)
                            }
                            .frame(minWidth: 110, maxWidth: .infinity, alignment: .leading)
                            notificationToggle(kind, keyPath: \.listBadge, label: "\(kind.title) list badge")
                            notificationToggle(kind, keyPath: \.systemNotification, label: "\(kind.title) notification")
                            notificationToggle(kind, keyPath: \.appBadge, label: "\(kind.title) dock badge")
                            notificationToggle(kind, keyPath: \.sound, label: "\(kind.title) sound")
                        }
                    }
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 4)
            }
            Section {
                Toggle("Only when something needs me", isOn: $store.onlyWhenNeeded)
                Button("Manage permissions…") { PermissionPanel.shared.show(store: store) }
            }
        }
    }

    private func notificationToggle(
        _ kind: WorkStatusKind,
        keyPath: WritableKeyPath<NotificationChannelSettings, Bool>,
        label: String
    ) -> some View {
        Toggle(label, isOn: Binding(
            get: { store.notificationPreferences[kind][keyPath: keyPath] },
            set: { store.notificationPreferences[kind][keyPath: keyPath] = $0 }
        ))
        .labelsHidden()
        .toggleStyle(.checkbox)
        .accessibilityLabel(label)
    }

    @State private var taskSettings = false

    private var general: some View {
        WorkspaceForm {
            if store.activeProfile.isDemo || store.hasFullLocalSession {
                Button("New task") { taskSettings = true }
                    .sheet(isPresented: $taskSettings) { NewTaskSettings(source: store.taskSource).id(store.accountMark) }
            }
            Section("Decisions") {
                Toggle(isOn: Binding(
                    get: { store.decideController.isEnabled },
                    set: { enabled in
                        store.decideController.isEnabled = enabled
                        if !enabled && store.workspaceMode == .decide {
                            store.workspaceMode = .workbench
                        } else if enabled {
                            Task { await store.decideController.reload() }
                        }
                    }
                )) {
                    Text("Swipe to decide")
                    Text("Use two fingers or the arrow keys. Press ⌘Z within 4 seconds to undo.")
                }
            }
            if store.canManageBackgroundService {
                BackgroundServiceSettings(store: store).id(store.accountMark)
            }
        }
    }

    private var approvals: some View {
        WorkspaceForm {
            if store.isLocalSession, let client = store.client {
                Group {
                    LiveCommandSetting(store: store, client: client)
                    FastApprovalSettings(client: client)
                }.id(ObjectIdentifier(client))
            }
            Section("Local confirmation") {
                Toggle(isOn: Binding(
                    get: { store.requireApprovalConfirmation },
                    set: { store.setRequireApprovalConfirmation($0) }
                )) {
                    Text("Require Touch ID or password for approvals")
                    Text("Applies to plans, permissions, and merges.")
                }
            }
            if store.canManageBackgroundService {
                TouchIDApprovalSettings(store: store).id(store.accountMark)
            }
            if !store.activeProfile.isDemo && store.client != nil {
                Section("Project approval rules") {
                    Button("Open approval rules in browser…") {
                        store.openInBrowser(path: "/settings/approval")
                    }
                }
            }
        }
    }

    private var integrations: some View {
        WorkspaceForm {
            Section("Chat apps") {
                Button("Connect a chat app…") {
                    store.isPhonePairSheetOpen = true
                }
            }
            Section("Workspace integrations") {
                Text("Manage GitHub, MCP tools, and 1Password in the web console.")
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if !store.activeProfile.isDemo && store.client != nil {
                    Button("Open integrations in browser…") {
                        store.openInBrowser(path: "/settings/integrations")
                    }
                } else {
                    Text("Start Toolroll or connect a workspace to manage integrations.")
                        .font(DesignTokens.typeFootnote)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var computers: some View {
        let profile = store.activeProfile
        return WorkspaceForm {
            SetupRefusal(store: store)
            Section("Current workspace") {
                if store.profiles.count > 1 {
                    Picker("Workspace", selection: Binding(
                        get: { store.activeProfile.name },
                        set: { name in Task { await store.switchProfile(name: name) } }
                    )) {
                        ForEach(store.profiles) { Text($0.displayTitle).tag($0.name) }
                    }
                } else {
                    Text(profile.isDemo ? "Demo workspace · Offline preview" : profile.displayTitle)
                }
                if !profile.isDemo {
                    LabeledContent("Server", value: profile.origin).textSelection(.enabled)
                    LabeledContent("Account", value: profile.account).textSelection(.enabled)
                    if store.client == nil {
                        Label("Not connected", systemImage: "wifi.slash")
                    } else if !store.sseConnected {
                        Label("Updates paused", systemImage: "wifi.slash")
                    }
                }
            }
            ComputerUseSettings(store: store)
            Section("Mac permissions") {
                Button("Manage permissions…") {
                    PermissionPanel.shared.show(store: store)
                }
            }
            Section("Connections") {
                if !store.isLocalSession {
                    Button(profile.isDemo ? "Leave demo and start Toolroll on this Mac" : "Start Toolroll on this Mac") {
                        Task { await store.startLocalEngine() }
                    }
                }
                Button(store.isLocalSession ? "Reconnect to this Mac" : "Connect to running Toolroll on this Mac") {
                    Task { _ = await store.connectToLocalConsoleIfAvailable(silent: false, autoStart: true) }
                }
                Button("Connect to a remote server…") { store.isPairSheetOpen = true }
                if !profile.isDemo && store.client != nil {
                    Button("Manage computers in browser…") {
                        store.openInBrowser(path: "/settings/computers")
                    }
                }
            }
        }
    }
}

private struct TouchIDApprovalSettings: View {
    let store: WorkbenchStore
    @State private var password = ""
    @State private var approvalError: String?
    @State private var verifying = false

    var body: some View {
        if !store.usesSavedLogin || store.hasKeychainPassword != false {
            let touchID = store.touchIDLabel == "Touch ID"
            Section(touchID ? "Touch ID approvals" : "Mac password approvals") {
                if store.hasKeychainPassword == nil {
                    Text("Couldn’t check Keychain.").foregroundStyle(ToolrollPalette.danger)
                    Button("Check again") { store.refreshTouchIDState() }
                } else if store.hasKeychainPassword == true {
                    if store.usesSavedLogin {
                        Text("Approvals use your saved login instead of this Keychain password.")
                    } else if !store.isTouchIDAvailable {
                        Text("Your password is saved. Local authentication is unavailable.")
                    }
                    Button("Remove password from Keychain") { approvalError = store.disableTouchID() }
                } else if !store.isTouchIDAvailable {
                    Text("Unavailable on this Mac.").foregroundStyle(.secondary)
                } else {
                    Text("Save your Toolroll password in Keychain. Use \(store.touchIDLabel) to confirm approvals that require it.")
                        .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    HStack {
                        SecureField("Toolroll password", text: $password)
                            .accessibilityLabel("Toolroll password")
                            .textContentType(.password)
                            .onSubmit(enableApprovals)
                        if verifying {
                            ProgressView()
                                .controlSize(.small)
                                .accessibilityLabel("Verifying password")
                        }
                        Button(touchID ? "Enable Touch ID" : "Save password", action: enableApprovals)
                            .disabled(password.isEmpty)
                    }
                    .disabled(verifying || store.signInBusy)
                    ForgotPasswordLink()
                }
                if let approvalError { Text(approvalError).foregroundStyle(ToolrollPalette.danger) }
            }
            .task {
                store.refreshTouchIDState()
            }
            .onDisappear {
                password = ""
            }
        }
    }

    private func enableApprovals() {
        guard !password.isEmpty, !verifying else { return }
        verifying = true
        approvalError = nil
        Task { [typed = password, sender = store.sender] in
            defer { verifying = false }
            guard store.still(sender) != nil else { return }
            let result = await store.enableTouchID(password: typed)
            approvalError = result.ok ? nil : result.message
        }
        password = ""
    }
}

struct LiveCommandSetting: View {
    let store: WorkbenchStore
    let client: ToolrollClient
    var project: ToolrollClient.ProjectSettingsSnapshot?
    var saveProject: ((CommandChoice, String, String?) -> Void)?
    @State private var setting: ToolrollClient.CommandDefault?
    @State private var loading = true
    @State private var pending: CommandChoice?
    @State private var password = ""
    @State private var problem: String?
    @State private var saving = false

    var body: some View {
        Group {
            if project != nil || setting != nil || problem != nil {
                Section {
                    if let project {
                        Picker(CommandChoice.title, selection: Binding(
                            get: { project.commandChoice ?? (project.liveCommandsShown ? .on : .off) },
                            set: { choose($0) }
                        )) {
                            ForEach(CommandChoice.allCases, id: \.self) { choice in
                                if choice != .useDefault || project.commandChoice != nil {
                                    Text(choice.label(defaultOn: project.commandDefaultOn)).tag(choice)
                                }
                            }
                        }
                        Text(CommandChoice.warning).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                        if !project.liveCommandsShown, store.passwordSet == true { ForgotPasswordLink() }
                    } else if let setting {
                        Toggle(CommandChoice.title, isOn: Binding(get: { setting.on }, set: { choose($0 ? .on : .off) }))
                            .toggleStyle(.switch)
                            .disabled(!setting.on && setting.canEnable == false)
                        if let notice = setting.notice {
                            Text(CommandChoice.stopped)
                            Button("Dismiss") { saveDefault(setting, dismiss: notice) }
                        }
                        if setting.canEnable != false || setting.notice == nil {
                            Text(setting.canEnable == false ? CommandChoice.shared : CommandChoice.defaultWarning)
                                .font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                        }
                    }
                    if let problem {
                        Text(problem)
                        Button("Reload") { Task { await reload() } }
                    }
                }
                .disabled(saving)
                .alert("Show commands for \(project?.projectName ?? "all projects")?", isPresented: Binding(
                    get: { pending != nil }, set: { if !$0 { pending = nil } }
                ), presenting: pending) { choice in
                    SecureField("Toolroll password", text: $password)
                    Button("Cancel", role: .cancel) { password = "" }
                    if store.isTouchIDEnabled {
                        Button("Confirm with \(store.touchIDLabel)") { submit(choice, touch: true) }
                    }
                    Button("Show commands") { submit(choice) }.disabled(password.isEmpty)
                } message: { choice in
                    Text(project == nil ? CommandChoice.defaultWarning :
                         choice == .useDefault ? "Use the default and show commands. " + CommandChoice.warning : CommandChoice.warning)
                }
            } else if loading {
                ProgressView()
                    .task {
                        await reload()
                        loading = false
                    }
            }
        }
        .onChange(of: project) { _, _ in pending = nil; password = "" }
        .onDisappear { pending = nil; password = "" }
    }

    private func choose(_ choice: CommandChoice) {
        password = ""
        switch choice.approval(defaultOn: project?.commandDefaultOn ?? false, passwordSet: store.passwordSet) {
        case .save: submit(choice)
        case .setPassword:
            if project != nil { store.isProjectSettingsOpen = false }
            ToolrollWindowCoordinator.shared.showMainWindow()
            store.openSetPassword()
        case .confirm: pending = choice
        }
    }

    private func reload() async {
        guard store.client === client else { return }
        let sender = store.sender
        do {
            let value = try await client.commandDefault()
            guard !Task.isCancelled, store.still(sender) != nil else { return }
            setting = value
            problem = nil
        } catch {
            guard !Task.isCancelled, store.still(sender) != nil else { return }
            setting = nil
            problem = "Couldn’t load command settings."
        }
    }

    private func saveDefault(_ setting: ToolrollClient.CommandDefault, dismiss notice: String) {
        guard !saving else { return }
        saving = true
        Task {
            defer { saving = false }
            await writeDefault(setting, notice: notice)
        }
    }

    private func writeDefault(_ previous: ToolrollClient.CommandDefault, proof: String = "", notice: String? = nil) async {
        let sender = store.sender
        guard store.client === client else { return }
        do {
            if let notice { try await client.dismissCommandNotice(notice) }
            else { try await client.changeCommandDefault(previous, password: proof) }
            guard store.still(sender) != nil else { return }
            await reload()
            if let setting, notice == nil ? setting.on == previous.on : setting.notice == notice {
                problem = "The setting didn’t change. Try again."
            }
        } catch {
            guard store.still(sender) != nil else { return }
            let handled = store.handleSignInRefusal(error)
            await reload()
            if !handled { problem = error.localizedDescription }
        }
    }

    private func submit(_ choice: CommandChoice, touch: Bool = false) {
        guard !saving, store.client === client else { return }
        let typed = password
        password = ""
        if project != nil {
            saveProject?(choice, typed, touch ? "Show commands" : nil)
            return
        }
        guard let setting else { return }
        saving = true
        problem = nil
        Task { [sender = store.sender] in
            defer { saving = false }
            guard !Task.isCancelled, store.client === client, store.still(sender) != nil else { return }
            let proof = touch ? await store.unlockPasswordWithTouchID(reason: "Show commands for all projects") : typed
            guard let proof, !Task.isCancelled, store.client === client, store.still(sender) != nil else { return }
            await writeDefault(setting, proof: proof)
        }
    }
}

private struct BackgroundServiceSettings: View {
    let store: WorkbenchStore
    @State private var serviceError: String?

    var body: some View {
        Section("Background service") {
            if let status = store.backgroundServiceStatus {
                Text(status.detail).fixedSize(horizontal: false, vertical: true)
                Button(status.enabled ? "Remove login item" : "Start at login") {
                    serviceError = nil
                    Task {
                        let result = await store.setBackgroundServiceEnabled(!status.enabled)
                        if !result.ok { serviceError = result.message }
                    }
                }
                .disabled(store.isUpdatingBackgroundService)
                if store.isUpdatingBackgroundService {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityLabel("Updating login item")
                }
                if let serviceError { Text(serviceError).foregroundStyle(ToolrollPalette.danger) }
            } else {
                ProgressView("Checking login settings…")
            }
        }
        .task {
            await store.refreshBackgroundServiceStatus()
        }
    }
}

private struct FastApprovalSettings: View {
    let client: ToolrollClient
    @State private var preview: FastApprovals?
    @State private var problem: String?
    @State private var confirming = false
    @State private var password = ""
    @State private var saving = false

    var body: some View {
        Section("Approvals and safety") {
            if let preview {
                Toggle("Fast", isOn: Binding(get: { preview.on }, set: { _ in confirming = true }))
                    .disabled(saving || preview.problem != nil)
                    .alert(preview.on ? "Restore previous approvals?" : "Turn on Fast?", isPresented: $confirming) {
                        SecureField("Toolroll password", text: $password)
                        Button("Cancel", role: .cancel) { password = "" }
                        Button(preview.on ? "Restore" : "Turn on") {
                            let typed = password
                            password = ""
                            Task { await update(preview, password: typed) }
                        }
                    } message: {
                        Text(preview.restore ?? FastApprovals.summary)
                    }
                Text(FastApprovals.summary)
                Text(FastApprovals.exceptions)
                if !preview.projects.isEmpty {
                    DisclosureGroup("Projects (\(preview.projects.count))") { Text(preview.projects.joined(separator: ", ")) }
                }
                if let restore = preview.restore { Text(restore) }
                if let reason = preview.problem { Text(reason).foregroundStyle(.secondary) }
            } else if problem == nil {
                ProgressView("Loading approval settings…")
                    .controlSize(.small)
            }
            if let problem {
                Text(problem)
                    .foregroundStyle(ToolrollPalette.danger)
                Button("Reload") { Task { await update() } }.disabled(saving)
            }
        }
        .task { await update() }
        .onDisappear { password = "" }
    }

    private func update(_ previous: FastApprovals? = nil, password: String = "") async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        do {
            let reply: ToolrollClient.FastReply
            if let previous { reply = try await client.changeFast(previous, password: password) }
            else { reply = try await client.fastApprovals() }
            preview = reply.fast
            problem = reply.problem
        } catch {
            problem = "Couldn’t load Fast approvals. Check your connection and sign-in."
        }
    }
}

private struct PhoneAccessSettings: View {
    let store: WorkbenchStore
    let client: ToolrollClient
    @State private var access: PhoneTerminalAccess?
    @State private var problem: String?
    @State private var refresh = UUID()

    var body: some View {
        WorkspaceForm {
            if store.isLocalSession {
                Button("Pair iPhone") { store.isPhonePairSheetOpen = true }
            } else {
                Text("Open Toolroll on your Mac to pair an iPhone.")
            }
            if let problem {
                Text(problem)
                Button("Refresh") { refresh = UUID() }
            }
            ForEach(access?.unlocked ?? [], id: \.session) { phone in
                PhoneSessionRow(phone: phone, recheck: { refresh = UUID() }) {
                    do { try await client.endPhoneSession(phone); refresh = UUID() }
                    catch { problem = "Couldn’t end the session." }
                }
            }
            if let access, problem == nil {
                if !access.enabled {
                    Text("Terminal access is unavailable on this Mac.")
                } else if access.rows.isEmpty {
                    Text("No iPhones have terminal access.")
                } else {
                    let groups = Dictionary(grouping: access.rows, by: \.device)
                    ForEach(groups.keys.sorted(), id: \.self) { device in
                        if let rows = groups[device], let all = rows.first(where: \.isDefault) {
                            PhoneTerminalSettings(store: store, client: client, all: all, projects: rows.filter { !$0.isDefault }) {
                                refresh = UUID()
                            }
                            .id(all.id)
                        }
                    }
                }
            } else if problem == nil { ProgressView() }
        }
        .task(id: refresh) {
            do {
                let updated = try await client.phoneTerminalAccess()
                if !Task.isCancelled { access = updated; problem = nil }
            }
            catch { if !Task.isCancelled { problem = "Couldn’t check phone settings." } }
        }
    }
}

struct PhoneSessionRow: View {
    let phone: PhoneTerminalAccess.Unlocked
    var recheck: () -> Void = {}
    let end: () async -> Void
    @State private var saving = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { tick in
            let minutes = Int(ceil((phone.end / 1000 - tick.date.timeIntervalSince1970) / 60))
            HStack {
                VStack(alignment: .leading) {
                    Text(phone.name)
                    let start = Date(timeIntervalSince1970: phone.unlocked / 1000)
                    Text("\(phone.account) · Unlocked at \(start.formatted(date: .omitted, time: .shortened))")
                        .foregroundStyle(.secondary)
                    if minutes > 0 {
                        Text("\(minutes) min left").foregroundStyle(.secondary)
                    }
                }
                Spacer()
                Button("End session") {
                    saving = true
                    Task { await end(); saving = false }
                }.fixedSize().disabled(saving)
            }
            .onChange(of: minutes <= 0, initial: true) { _, due in
                if due { recheck() }
            }
        }
    }
}

private struct PhoneTerminalSettings: View {
    typealias Level = PhoneTerminalAccess.Level
    typealias Row = PhoneTerminalAccess.Row
    let store: WorkbenchStore
    @State private var typing = false
    let client: ToolrollClient
    let all: Row
    let projects: [Row]
    let reload: () -> Void
    @State private var level: Level
    @State private var relay: Bool
    @State private var edits: [String: String] = [:]
    @State private var password = ""
    @State private var saving = false
    @State private var errorMessage: String?

    init(store: WorkbenchStore, client: ToolrollClient, all: Row, projects: [Row], reload: @escaping () -> Void) {
        self.client = client
        self.store = store
        self.all = all
        self.projects = projects
        self.reload = reload
        _level = State(initialValue: all.before)
        _relay = State(initialValue: all.previousRelay != nil && all.previousRelay == all.approvedRelay)
    }

    private var wasAway: Bool { all.previousRelay != nil && all.previousRelay == all.approvedRelay }
    private var route: String? { level == .off || !relay ? nil : all.approvedRelay }
    private func original(_ row: Row) -> String { row.inherited ? "inherit" : row.before.rawValue }
    private func choice(_ row: Row) -> String { edits[row.project] ?? original(row) }
    private func effective(_ row: Row) -> (level: Level, relay: String?) {
        guard let value = Level(rawValue: choice(row)) else { return (level, route) }
        if value == .off { return (.off, nil) }
        if level != .off { return (value, route) }
        let keepRelay = !row.inherited && row.before != .off && row.previousRelay == row.approvedRelay
        return (value, keepRelay ? row.previousRelay : nil)
    }
    private var widening: Bool {
        all.widens(to: level, relay: route) || projects.contains { row in
            let next = effective(row)
            return row.widens(to: next.level, relay: next.relay)
        }
    }

    var body: some View {
        let count = projects.filter { choice($0) != "inherit" }.count
        Section {
            LabeledContent {
                Picker("All projects", selection: $level) {
                    ForEach(Level.allCases, id: \.self) { Text($0.label).tag($0) }
                }
                .labelsHidden().pickerStyle(.segmented).fixedSize()
            } label: {
                Text("Terminals")
                Text("All projects, including new ones")
            }
            if level != .off, all.approvedRelay != nil {
                Toggle(isOn: $relay) {
                    Text("Use away from home")
                    Text("Works when your phone isn't on the same network.")
                }.toggleStyle(.switch)
            }
            DisclosureGroup {
                if projects.isEmpty { Text("No projects yet.").foregroundStyle(.secondary) }
                ForEach(projects) { row in
                    Picker(selection: Binding(get: { choice(row) }, set: { value in
                        edits[row.project] = value == original(row) ? nil : value
                    })) {
                        Text("Same as all projects").tag("inherit")
                        ForEach(Level.allCases, id: \.self) { Text($0.label).tag($0.rawValue) }
                    } label: {
                        Text(row.name).lineLimit(nil)
                        if level == .off, effective(row).level != .off, all.approvedRelay != nil {
                            Text(effective(row).relay == all.approvedRelay ? "Also away from home" : "Same network only")
                        }
                    }
                }
            } label: {
                LabeledContent("Exceptions", value: count == 0 ? "None" : String(count))
            }
        } header: {
            HStack {
                Text(all.deviceName).font(.headline)
                Spacer()
                Text(all.connection).foregroundStyle(.secondary)
            }
        } footer: {
            VStack(alignment: .leading, spacing: 12) {
                if level == .control || projects.contains(where: { effective($0).level == .control }) {
                    Text("This phone can run commands on your Mac as you, including outside project folders.")
                } else if level == .watch || projects.contains(where: { effective($0).level == .watch }) {
                    Text("Terminal output can include secrets.")
                }
                if level != all.before || relay != wasAway || !edits.isEmpty {
                    let deviceAuth = widening && store.isTouchIDEnabled && !typing
                    if widening && !deviceAuth {
                        SecureField("Your Toolroll password", text: $password).textFieldStyle(.roundedBorder)
                            .onSubmit { save(confirm: false) }
                    }
                    if let errorMessage { Text(errorMessage) }
                    HStack {
                        Spacer()
                        Button("Cancel") {
                            level = all.before
                            relay = wasAway
                            edits = [:]
                            password = ""
                            if errorMessage != nil { reload() }
                            errorMessage = nil
                        }
                        if deviceAuth {
                            Button("Confirm with \(store.touchIDLabel)") { save(confirm: true) }
                                .buttonStyle(.borderedProminent).fixedSize()
                        } else {
                            Button("Save") { save(confirm: false) }.buttonStyle(.borderedProminent)
                                .disabled(widening && password.isEmpty)
                        }
                    }
                    if deviceAuth {
                        Button("Use password instead") { typing = true }
                            .buttonStyle(.link).frame(maxWidth: .infinity, alignment: .trailing)
                    }
                }
            }.fixedSize(horizontal: false, vertical: true)
        }
        .disabled(saving)
        .onChange(of: level) { _, value in
            if value == .off { relay = false }
            resetProof()
        }
        .onChange(of: relay) { resetProof() }
        .onChange(of: edits) { resetProof() }
    }

    private func resetProof() {
        typing = false
        password = ""
        errorMessage = nil
    }

    private func save(confirm: Bool) {
        guard !saving, confirm || !widening || !password.isEmpty else { return }
        saving = true
        let typed = widening ? password : ""
        resetProof()
        Task { [level, relay, edits] in
            defer { saving = false }
            let secret: String
            if confirm {
                guard store.client === client, let proof = await store.unlockPasswordWithTouchID(
                    reason: "Change terminal access for \(all.deviceName)"
                ) else { return }
                secret = proof
            } else {
                secret = typed
            }
            guard !Task.isCancelled, store.client === client, self.level == level, self.relay == relay, self.edits == edits else { return }
            do {
                try await client.changePhoneTerminalAccess(all, level: level, relay: relay, exceptions: edits, password: secret)
                reload()
            } catch ToolrollClientError.refused(let message) {
                errorMessage = message
            } catch {
                errorMessage = "Couldn’t confirm the save. Cancel to reload Phone settings."
            }
        }
    }
}
