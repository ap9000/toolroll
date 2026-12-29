import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.FastApprovals
import struct ToolrollShared.NotificationChannelSettings
import enum ToolrollShared.WorkStatusKind

enum SettingsPane: String, CaseIterable {
    case general, appearance, agents, keyboard, notifications, phone, connection, about

    var title: String {
        switch self {
        case .general: "General"
        case .appearance: "Appearance"
        case .agents: "Agents & Lead"
        case .keyboard: "Keyboard"
        case .phone: "Phone"
        case .notifications: "Notifications"
        case .connection: "Connection & Account"
        case .about: "About"
        }
    }

    var symbol: String {
        switch self {
        case .general: Vocabulary.Symbols.general
        case .appearance: Vocabulary.Symbols.appearance
        case .agents: Vocabulary.Symbols.agents
        case .keyboard: "keyboard"
        case .phone: "iphone"
        case .notifications: Vocabulary.Symbols.notifications
        case .connection: Vocabulary.Symbols.network
        case .about: "info.circle"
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

    func showSettings(_ pane: SettingsPane) {
        notifier.discardTap()
        settingsPane = pane
        ToolrollWindowCoordinator.shared.openSettingsWindow?()
    }

    func showWorkspacePairing() {
        showSettings(.connection)
        isPairSheetOpen = true
    }

    func showPhonePairing() {
        showSettings(.notifications)
        isPhonePairSheetOpen = true
    }
}

struct WorkbenchSettings: View {
    @Bindable var store: WorkbenchStore

    var body: some View {
        NavigationSplitView {
            List(SettingsPane.allCases, id: \.self, selection: Binding(
                get: { store.settingsPane },
                set: { if let pane = $0 { store.settingsPane = pane } }
            )) { pane in
                Label(pane.title, systemImage: pane.symbol)
                    .foregroundColor(ToolrollPalette.isThemed ? ToolrollPalette.ink : nil)
            }
            .listStyle(.sidebar)
            .workspaceList()
            .navigationSplitViewColumnWidth(min: 196, ideal: 210, max: 260)
        } detail: {
            detail
                .frame(minWidth: 460)
                .workspaceBackground()
                .navigationTitle(store.settingsPane.title)
        }
        .frame(minWidth: 680, idealWidth: 780, minHeight: 480, idealHeight: 600)
        .preferredColorScheme(WorkspaceThemeEngine.shared.preferredColorScheme)
        .sheet(isPresented: $store.isPairSheetOpen) {
            PairWorkspaceSheet(store: store).dismissSheetOnOutsideClick()
        }
        .sheet(isPresented: $store.isPhonePairSheetOpen) {
            PhonePairSheet(store: store)
                .id(store.client.map(ObjectIdentifier.init))
                .dismissSheetOnOutsideClick()
        }
        .workspaceTheme()
    }

    @ViewBuilder private var detail: some View {
        switch store.settingsPane {
        case .general:
            general
        case .appearance:
            AppearanceSettings(store: store)
        case .agents:
            WorkspaceForm {
                ToolDiagnosticsSection(store.agentsRead.toolDiagnostics)
                SetupRefusal(store: store)
                SetupSections(store: store)
                    .id(store.client.map(ObjectIdentifier.init))
                Section {
                    if !store.activeProfile.isDemo {
                        Button("Rescan") { Task { await store.refreshSetupState() } }
                    }
                    if store.isSetupOpen {
                        Button("Start working") {
                            store.completeSetup()
                            ToolrollWindowCoordinator.shared.showMainWindow()
                        }
                    }
                    if store.isSetupOpen, let first = store.allProjects.first {
                        Button("Start chat in \(first)") {
                            store.startFirstChatFromSetup(in: first)
                            ToolrollWindowCoordinator.shared.showMainWindow()
                        }
                        .lineLimit(1).truncationMode(.middle).help(first)
                    }
                }
            }
            .task(id: store.client.map(ObjectIdentifier.init)) { await store.refreshSetupState() }
        case .keyboard:
            KeyboardSettings(store: store)
        case .phone:
            if let client = store.client, !store.activeProfile.isDemo {
                PhoneAccessSettings(store: store, client: client).id(ObjectIdentifier(client))
            } else {
                Text("Sign in on this Mac to manage phone access.")
            }
        case .notifications:
            notificationsForm
        case .connection:
            connection
        case .about:
            AboutUpdateView()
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
                Button("Connect a chat app…") { store.isPhonePairSheetOpen = true }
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
            if store.isLocalSession, let client = store.client {
                FastApprovalSettings(client: client).id(ObjectIdentifier(client))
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
                MacServiceSettings(store: store).id(store.accountMark)
            }
        }
    }

    private var connection: some View {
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
            Section {
                if !store.isLocalSession {
                    Button(profile.isDemo ? "Leave demo and start Toolroll on this Mac" : "Start Toolroll on this Mac") {
                        Task { await store.startLocalEngine() }
                    }
                }
                Button(store.isLocalSession ? "Reconnect to this Mac" : "Connect to running Toolroll on this Mac") {
                    Task { _ = await store.connectToLocalConsoleIfAvailable(silent: false) }
                }
                Button("Connect to a remote server…") { store.isPairSheetOpen = true }
            }
        }
    }
}

private struct MacServiceSettings: View {
    let store: WorkbenchStore
    @State private var password = ""
    @State private var approvalError: String?
    @State private var verifying = false
    @State private var serviceError: String?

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
                            .textContentType(.password)
                            .onSubmit(enableApprovals)
                        if verifying { ProgressView().controlSize(.small) }
                        Button(touchID ? "Enable Touch ID" : "Save password", action: enableApprovals)
                            .disabled(password.isEmpty)
                    }
                    .disabled(verifying || store.signInBusy)
                    ForgotPasswordLink()
                }
                if let approvalError { Text(approvalError).foregroundStyle(ToolrollPalette.danger) }
            }
        }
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
                if store.isUpdatingBackgroundService { ProgressView().controlSize(.small) }
                if let serviceError { Text(serviceError).foregroundStyle(ToolrollPalette.danger) }
            } else {
                ProgressView("Checking login settings…")
            }
        }
        .task {
            store.refreshTouchIDState()
            await store.refreshBackgroundServiceStatus()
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
            }
            if let problem {
                Text(problem)
                Button("Reload") { Task { await update() } }.disabled(saving)
            }
        }
        .task { await update() }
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
                    Text("Turn on phone access and pair your iPhone in the web console under Settings → Phone.")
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
