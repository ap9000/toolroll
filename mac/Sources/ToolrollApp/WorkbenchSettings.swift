import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.FastApprovals
import struct ToolrollShared.NotificationChannelSettings
import enum ToolrollShared.WorkStatusKind

enum SettingsPane: String, CaseIterable {
    case general, appearance, agents, keyboard, notifications, phone, connection

    var title: String {
        switch self {
        case .general: "General"
        case .appearance: "Appearance"
        case .agents: "Agents & Lead"
        case .keyboard: "Keyboard"
        case .phone: "Phone"
        case .notifications: "Notifications"
        case .connection: "Connection & Account"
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
        }
    }
}

extension WorkbenchStore {
    func showSettings(_ pane: SettingsPane) {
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
                PhoneAccessSettings(client: client).id(ObjectIdentifier(client))
            } else {
                Text("Sign in on this Mac to manage phone access.")
            }
        case .notifications:
            notificationsForm
        case .connection:
            connection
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
                Button("Pair phone…") { store.isPhonePairSheetOpen = true }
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

    private var general: some View {
        WorkspaceForm {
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
    let client: ToolrollClient
    @State private var access: PhoneTerminalAccess?
    @State private var failed = false
    @State private var refresh = UUID()

    var body: some View {
        WorkspaceForm {
            if failed {
                Text("Couldn’t load phone settings.")
                Button("Retry") { refresh = UUID() }
            } else if let access {
                if !access.enabled {
                    Text("Terminal access is unavailable on this Mac.")
                } else if access.rows.isEmpty {
                    Text("Pair your iPhone in the web console under Settings → Phone.")
                } else {
                    let groups = Dictionary(grouping: access.rows, by: \.device)
                    ForEach(groups.keys.sorted(), id: \.self) { device in
                        if let rows = groups[device], let first = rows.first {
                            Section("Terminal access · \(first.deviceName)") {
                                ForEach(rows) { row in
                                    PhoneProjectGrant(client: client, row: row) { refresh = UUID() }
                                }
                            }
                        }
                    }
                }
            } else { ProgressView() }
        }
        .task(id: refresh) {
            access = nil
            failed = false
            do { access = try await client.phoneTerminalAccess() }
            catch { if !Task.isCancelled { failed = true } }
        }
    }
}

private struct PhoneProjectGrant: View {
    let client: ToolrollClient
    let row: PhoneTerminalAccess.Row
    let reload: () -> Void
    @State private var level: PhoneTerminalAccess.Level
    @State private var relay: Bool
    @State private var password = ""
    @State private var saving = false
    @State private var errorMessage: String?

    init(client: ToolrollClient, row: PhoneTerminalAccess.Row, reload: @escaping () -> Void) {
        self.client = client
        self.row = row
        self.reload = reload
        _level = State(initialValue: row.before)
        _relay = State(initialValue: row.previousRelay != nil && row.previousRelay == row.approvedRelay)
    }

    private var route: String? { level == .off || !relay ? nil : row.approvedRelay }
    private var widening: Bool {
        (row.before == .off && level != .off) || (row.before == .watch && level == .control) ||
        (route != nil && route != row.previousRelay)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Picker(row.name, selection: $level) {
                ForEach(PhoneTerminalAccess.Level.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            .onChange(of: level) { _, value in
                password = ""
                if value == .off { relay = false }
            }
            if level != .off, row.approvedRelay != nil {
                Toggle("Allow relay access", isOn: $relay).onChange(of: relay) { password = "" }
            }
            if level != row.before || route != row.previousRelay {
                Text("\(row.deviceName) · \(row.account) · \(row.name)").font(.headline)
                Text("\(row.before.label)\(row.previousRelay.map { " via " + $0 } ?? "") → \(level.label)")
                if level != .off {
                    Text(route.map { "Direct and " + $0 } ?? "Direct only")
                    Text("Terminal output can include secrets.")
                }
                if level == .control {
                    Text("This phone can run commands in existing terminals as your Mac user. Commands can reach files outside the project.")
                }
                if widening { SecureField("Your Toolroll password", text: $password) }
                if let errorMessage { Text(errorMessage).foregroundStyle(.secondary) }
                HStack {
                    Button("Cancel") { password = ""; reload() }
                    Spacer()
                    Button("Save changes") {
                        guard !saving else { return }
                        saving = true
                        let secret = password
                        password = ""
                        Task {
                            defer { saving = false }
                            do {
                                try await client.changePhoneTerminalAccess(row, level: level, relay: relay, password: secret)
                                reload()
                            } catch { errorMessage = "Couldn’t save changes. Check your password or cancel to refresh." }
                        }
                    }
                    .disabled(widening && password.isEmpty)
                }
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .disabled(saving)
    }
}
