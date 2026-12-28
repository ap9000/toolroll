import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import enum ToolrollShared.TurboWords

struct ProjectTurboSection: View {
    let store: WorkbenchStore
    let snapshot: ToolrollClient.ProjectSettingsSnapshot
    let settings: TurboSettings
    let finished: (Bool, String) async -> Void
    @Environment(\.toolrollSecondary) private var muted
    @State private var enabled: Bool
    @State private var selection: Set<String>
    @State private var password = ""
    @State private var saving = false

    init(store: WorkbenchStore, snapshot: ToolrollClient.ProjectSettingsSnapshot, settings: TurboSettings,
         finished: @escaping (Bool, String) async -> Void) {
        self.store = store
        self.snapshot = snapshot
        self.settings = settings
        self.finished = finished
        _enabled = State(initialValue: settings.enabled)
        _selection = State(initialValue: settings.selection)
    }

    var body: some View {
        Section("Turbo mode") {
            Toggle(isOn: $enabled) {
                Text("Approve routine steps automatically")
                Text("Applies to Claude chats in this project.")
            }
            .toggleStyle(.switch)
            .disabled(!settings.canChange)
            if enabled {
                if let who = settings.pausedBy {
                    Text("Paused by \(who). Every step asks until you resume.")
                }
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(settings.scopes) { scope in
                        Toggle(scope.label, isOn: Binding(
                            get: { selection.contains(scope.id) },
                            set: { on in
                                if on {
                                    selection.insert(scope.id)
                                } else {
                                    selection.remove(scope.id)
                                    if settings.enabled && selection.isSubset(of: settings.selection) {
                                        Task { await save() }
                                    }
                                }
                            }
                        ))
                    }
                    if selection.isEmpty {
                        Text("No routine steps selected.").font(.callout).foregroundStyle(muted)
                    }
                }
                .toggleStyle(.switch)
                .padding(.leading, 16)
                .disabled(!settings.canChange)
                VStack(alignment: .leading, spacing: 4) {
                    Text("Always asks before \(TurboWords.alwaysAsks.lowercased())")
                    if enabled != settings.enabled || selection != settings.selection {
                        permissionDetails
                    } else {
                        DisclosureGroup("Other permissions") { permissionDetails }
                    }
                }
                .foregroundStyle(muted)
                .font(.callout).fixedSize(horizontal: false, vertical: true)
            }
            if !settings.canChange {
                Text("An approver for this project changes Turbo mode.").foregroundStyle(muted)
            } else if settings.enabled != enabled || selection != settings.selection {
                let needsPassword = settings.needsPassword(enabled: enabled, selection: selection)
                Text(!enabled ? "Running Turbo chats will ask before each step. Claude returns to its usual permissions with the next message."
                     : settings.enabled ? "Applies from the next step." : "Applies from the next message.")
                    .font(.footnote).foregroundStyle(muted)
                if needsPassword {
                    SecureField("Toolroll password", text: $password)
                }
                HStack {
                    Button(enabled == settings.enabled ? "Save scopes" : enabled ? "Turn on" : "Turn off") {
                        Task { await save() }
                    }
                    .buttonStyle(.bordered)
                    .disabled(needsPassword && password.isEmpty)
                }
            }
            if saving { ProgressView("Saving…").controlSize(.small) }
        }
        .disabled(saving)
        .onChange(of: enabled) { password = "" }
        .onChange(of: selection) { password = "" }
    }

    private var permissionDetails: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Claude also asks about project tools, pushes, merges, publishing, deployments, changes to Git, hooks or agent settings and steps Toolroll can’t verify.")
            Text("Tests and builds run project code. Other agents run without asking. Claude asks separately in Terminal.")
        }
    }

    private func save() async {
        guard !saving, let client = store.client, snapshot == store.projectSettingsSnapshot else { return }
        saving = true
        defer { saving = false }
        let proof = password
        password = ""
        do {
            let message = try await client.setProjectTurbo(snapshot, enabled: enabled, selection: selection, password: proof)
            guard store.client === client else { return }
            await store.refreshDirectChats(pushed: true)
            if store.projectSettingsSnapshot == snapshot { await finished(false, message) }
        } catch {
            guard store.client === client, store.projectSettingsSnapshot == snapshot else { return }
            await finished(true, error.localizedDescription)
        }
    }
}
