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
                    Button("Open appearance file…") {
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
