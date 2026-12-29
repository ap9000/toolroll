import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct AppearanceSettings: View {
    let store: WorkbenchStore
    private var themeEngine: WorkspaceThemeEngine { .shared }
    private var cfg: WorkspaceAppearanceConfig { themeEngine.config }

    var body: some View {
        WorkspaceForm {
            AppearancePicker(themeEngine.appearance)
            Section("Layout") {
                TerminalEngineSettings(store: store)
                Picker("Sidebar position", selection: Binding(
                    get: { cfg.listSide },
                    set: { themeEngine.apply(listSide: $0) }
                )) {
                    Text("Left").tag("left")
                    Text("Right").tag("right")
                }
            }
            Section {
                Button("Reset appearance to defaults") { themeEngine.resetAppearance() }
                if !store.activeProfile.isDemo {
                    Button("Open tui.toml") {
                        let url = WorkspaceThemeStore.configURL
                        if !FileManager.default.fileExists(atPath: url.path) {
                            themeEngine.apply(theme: cfg.activeTheme)
                        }
                        NSWorkspace.shared.open(url)
                    }
                }
            }
        }
    }
}

struct TerminalEngineSettings: View {
    let store: WorkbenchStore
    @AppStorage(TerminalEngine.preferenceKey) private var engine = TerminalEngine.preferred

    var body: some View {
        Picker("Terminal engine", selection: $engine) {
            Text("Ghostty").tag(TerminalEngine.ghostty)
            Text("SwiftTerm").tag(TerminalEngine.swiftTerm)
        }
        .onChange(of: engine) { _, _ in store.terminalEngineChanged() }
        if !store.terminalsAwaitingReconnect.isDisjoint(with: store.visibleTerminalIds) {
            Button("Reconnect open terminals") { Task { await store.reconnectTerminals() } }
        }
    }
}
