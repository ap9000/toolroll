import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct AppearanceSheet: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.dismiss) private var dismiss
    @State private var leadStylePrompt: String = ""

    private var themeEngine: WorkspaceThemeEngine { WorkspaceThemeEngine.shared }
    private var cfg: WorkspaceAppearanceConfig { themeEngine.config }

    private struct BuiltInTheme: Identifiable {
        let id: String
        let label: String
        let swatches: [Color]
    }

    private var builtInThemes: [BuiltInTheme] {
        [
            BuiltInTheme(id: "signal", label: "Signal (System)", swatches: [
                Color(red: 0.09, green: 0.09, blue: 0.09),
                Color(red: 0.93, green: 0.93, blue: 0.93),
                Color(red: 0.44, green: 0.72, blue: 1.0),
            ]),
            BuiltInTheme(id: "dark", label: "Signal Dark", swatches: [
                Color(red: 0.04, green: 0.04, blue: 0.04),
                Color(red: 0.11, green: 0.11, blue: 0.11),
                Color(red: 0.93, green: 0.93, blue: 0.93),
            ]),
            BuiltInTheme(id: "light", label: "Signal Light", swatches: [
                Color.white,
                Color(red: 0.94, green: 0.94, blue: 0.94),
                Color(red: 0.09, green: 0.09, blue: 0.09),
            ]),
            BuiltInTheme(id: "high-contrast", label: "High Contrast", swatches: [
                Color.black,
                Color(red: 0.25, green: 0.25, blue: 0.25),
                Color.white,
            ]),
        ]
    }

    private var savedCustomThemes: [CustomThemePalette] {
        cfg.savedThemes.values.sorted { $0.name < $1.name }
    }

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
                Section("Themes") {
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                        ForEach(builtInThemes) { item in
                            let active = cfg.activeTheme.lowercased() == item.id
                            themeTile(
                                name: item.label,
                                swatches: item.swatches,
                                active: active
                            ) {
                                themeEngine.apply(theme: item.id)
                            }
                        }
                    }
                }

                Section("Accent · \(SignalAccent.label(for: cfg.accent))") {
                    HStack(spacing: 10) {
                        ForEach(SignalAccent.presets) { preset in
                            let selected = cfg.accent == preset.hex
                            let swatch: Color = {
                                if SignalAccent.isDefaultInk(preset.hex) { return DesignTokens.tint }
                                if let rgb = SignalAccent.parseRGB(preset.hex) { return Color(red: rgb.r, green: rgb.g, blue: rgb.b) }
                                return ToolrollPalette.ink
                            }()
                            Button {
                                themeEngine.apply(accent: preset.hex)
                            } label: {
                                ZStack {
                                    Circle()
                                        .fill(swatch)
                                        .frame(width: 22, height: 22)
                                    if selected {
                                        Image(systemName: Vocabulary.Symbols.selected)
                                            .font(.system(size: 10, weight: .bold))
                                            .foregroundStyle(SignalAccent.isDefaultInk(preset.hex) ? DesignTokens.tintOnAction : .white)
                                    }
                                }
                                .frame(width: 28, height: 28)
                                .overlay {
                                    if selected {
                                        Circle().strokeBorder(swatch, lineWidth: 1.5)
                                    }
                                }
                                .contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(SignalAccent.isDefaultInk(preset.hex) ? "System" : preset.name)
                            .accessibilityAddTraits(selected ? .isSelected : [])
                            .help(SignalAccent.isDefaultInk(preset.hex) ? "System" : preset.name)
                        }
                        Spacer(minLength: 4)
                        ColorPicker("Custom", selection: Binding(
                            get: {
                                if let rgb = SignalAccent.parseRGB(cfg.accent) {
                                    return Color(red: rgb.r, green: rgb.g, blue: rgb.b)
                                }
                                return ToolrollPalette.ink
                            },
                            set: { chosen in
                                if let ns = NSColor(chosen).usingColorSpace(.sRGB) {
                                    let hex = SignalAccentRGB(r: Double(ns.redComponent), g: Double(ns.greenComponent), b: Double(ns.blueComponent)).hex
                                    themeEngine.apply(accent: hex)
                                }
                            }
                        ), supportsOpacity: false)
                        .labelsHidden()
                        .help("Pick any custom accent color")
                    }
                }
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

                if !savedCustomThemes.isEmpty {
                    Section("Saved themes") {
                        LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                            ForEach(savedCustomThemes) { pal in
                                let active = cfg.activeTheme == pal.name
                                themeTile(
                                    name: pal.name,
                                    swatches: swatches(for: pal),
                                    active: active
                                ) {
                                    themeEngine.apply(theme: pal.name)
                                }
                            }
                        }
                    }
                }

                Section("Customize with Lead") {
                    HStack {
                        TextField("Describe a theme", text: $leadStylePrompt)
                            .onSubmit { sendCustomizationToLead() }
                        Button("Ask Lead") { sendCustomizationToLead() }
                    }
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

                    Toggle("Glass controls", isOn: Binding(
                        get: { cfg.glassChrome },
                        set: { themeEngine.apply(glassChrome: $0) }
                    ))
                    .font(.system(size: 12.5))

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

    private func themeTile(name: String, swatches: [Color], active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                HStack(spacing: -3) {
                    ForEach(Array(swatches.enumerated()), id: \.offset) { _, color in
                        Circle()
                            .fill(color)
                            .frame(width: 14, height: 14)
                            .overlay(Circle().strokeBorder(ToolrollPalette.paper, lineWidth: 1.5))
                    }
                }
                Text(name)
                    .font(.system(size: 12, weight: active ? .semibold : .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                Spacer()
                if active {
                    Image(systemName: Vocabulary.Symbols.selected)
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.live)
                }
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func swatches(for pal: CustomThemePalette) -> [Color] {
        let hexes = [pal.ground, pal.paper, pal.ink, pal.selection ?? pal.live].compactMap { $0 }
        let colors = hexes.compactMap { raw -> Color? in
            guard let rgb = WorkspaceThemeStore.parseHex(raw) else { return nil }
            return Color(red: rgb.r, green: rgb.g, blue: rgb.b)
        }
        return colors.isEmpty ? [ToolrollPalette.paper, ToolrollPalette.ink] : colors
    }

    private func sendCustomizationToLead() {
        let userAsk = leadStylePrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let prompt = userAsk.isEmpty
            ? "Customize my Toolroll theme (currently \"\(cfg.activeTheme)\"). Suggest a refined color palette and apply it live."
            : "Update my Toolroll appearance live: \(userAsk)"
        leadStylePrompt = ""
        dismiss()
        store.isInspectorVisible = true
        store.inspectorTab = .lead
        Task {
            await store.sendLeadMessage(prompt)
        }
    }
}
