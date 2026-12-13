import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct AppearanceSheet: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.dismiss) private var dismiss
    private var themeEngine: WorkspaceThemeEngine { WorkspaceThemeEngine.shared }
    private var cfg: WorkspaceAppearanceConfig { themeEngine.config }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text("Appearance").font(.title2.weight(.semibold))
                Spacer()
                Button("Done") { dismiss() }.keyboardShortcut(.defaultAction)
            }
            .padding()
            Divider()

            Form {
                AppearancePicker(themeEngine.appearance)
                Section("Shortcuts") {
                    CardOverlaySettingsSection(controller: CardOverlayController.shared)
                    VoiceDictationSettingsSection(controller: VoiceDictationController.shared)
                }
                Section("Decisions") {
                    Toggle("Swipe to decide", isOn: Binding(
                        get: { store.decideController.isEnabled },
                        set: { enabled in
                            store.decideController.isEnabled = enabled
                            if !enabled && store.workspaceMode == .decide {
                                store.workspaceMode = .workbench
                            } else if enabled {
                                Task { await store.decideController.reload() }
                            }
                        }
                    ))
                    .font(.system(size: 12.5, weight: .medium))
                    Text("Use two fingers or the arrow keys to decide. Press ⌘Z within 4 seconds to undo.")
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Section("Approval security") {
                    Toggle("Require Touch ID or password for approvals", isOn: Binding(
                        get: { store.requireApprovalConfirmation },
                        set: { store.setRequireApprovalConfirmation($0) }
                    ))
                    .font(.system(size: 12.5, weight: .medium))
                    Text("Applies to plans, permissions, and merges.")
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Section("Layout") {
                    HStack {
                        Text("Density")
                            .font(.system(size: 12.5))
                            .foregroundStyle(ToolrollPalette.ink)
                        Spacer()
                        Picker("", selection: Binding(
                            get: { cfg.density },
                            set: { themeEngine.apply(density: $0) }
                        )) {
                            Text("Comfortable").tag("comfortable")
                            Text("Compact").tag("compact")
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                        .frame(width: 210)
                    }

                    HStack {
                        Text("Sidebar position")
                            .font(.system(size: 12.5))
                            .foregroundStyle(ToolrollPalette.ink)
                        Spacer()
                        Picker("", selection: Binding(
                            get: { cfg.listSide },
                            set: { themeEngine.apply(listSide: $0) }
                        )) {
                            Text("Left").tag("left")
                            Text("Right").tag("right")
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                        .frame(width: 210)
                    }

                    Toggle("Translucent sidebar", isOn: Binding(
                        get: { cfg.sidebarVibrancy },
                        set: { themeEngine.apply(sidebarVibrancy: $0) }
                    ))
                    .font(.system(size: 12.5))

                    Toggle("Show daily spend in sidebar", isOn: Binding(
                        get: { cfg.showCosts },
                        set: { themeEngine.apply(showCosts: $0) }
                    ))
                    .font(.system(size: 12.5))
                }
            }
            .formStyle(.grouped)
            Divider()
            HStack {
                Button("Reset to defaults") { themeEngine.resetToSignal() }
                Spacer()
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
            .padding()
        }
        .frame(width: 560, height: 540)
    }
}
