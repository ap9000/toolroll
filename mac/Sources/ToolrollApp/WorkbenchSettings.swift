import SwiftUI
import ToolrollCore
import ToolrollSharedUI

enum SettingsPane: String, CaseIterable {
    case general, appearance, agents, keyboard, notifications, connection

    var title: String {
        switch self {
        case .general: "General"
        case .appearance: "Appearance"
        case .agents: "Agents & Lead"
        case .keyboard: "Keyboard"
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
            }
            .listStyle(.sidebar)
            .navigationSplitViewColumnWidth(min: 196, ideal: 210, max: 260)
        } detail: {
            detail
                .frame(minWidth: 460)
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
    }

    @ViewBuilder private var detail: some View {
        switch store.settingsPane {
        case .general:
            general
        case .appearance:
            AppearanceSettings(store: store)
        case .agents:
            Form {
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
            .formStyle(.grouped)
            .task(id: store.client.map(ObjectIdentifier.init)) { await store.refreshSetupState() }
        case .keyboard:
            KeyboardSettings(store: store)
        case .notifications:
            Form {
                Toggle("Only when something needs me", isOn: $store.onlyWhenNeeded)
                Button("Pair phone…") { store.isPhonePairSheetOpen = true }
                Button("Manage permissions…") { PermissionPanel.shared.show(store: store) }
            }
            .formStyle(.grouped)
        case .connection:
            connection
        }
    }

    private var general: some View {
        Form {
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
            Section("Approvals") {
                Toggle(isOn: Binding(
                    get: { store.requireApprovalConfirmation },
                    set: { store.setRequireApprovalConfirmation($0) }
                )) {
                    Text("Require Touch ID or password for approvals")
                    Text("Applies to plans, permissions, and merges.")
                }
            }
        }
        .formStyle(.grouped)
    }

    private var connection: some View {
        let profile = store.activeProfile
        return Form {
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
        .formStyle(.grouped)
    }
}
