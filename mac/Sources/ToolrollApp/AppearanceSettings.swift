import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

private struct ThemeTokenSpec: Identifiable {
    let id: String
    let label: String
    let keyPath: KeyPath<CustomThemePalette, String?>
    let fallback: () -> Color
}

struct AppearanceSettings: View {
    let store: WorkbenchStore
    private var themeEngine: WorkspaceThemeEngine { .shared }
    private var cfg: WorkspaceAppearanceConfig { themeEngine.config }
    @State private var showCustomColors = false
    @State private var newThemeName = ""
    @State private var statusMessage: String?

    private static let accentSwatches: [(name: String, hex: String)] = DesignTokens.accentSwatches.map { ($0.name, $0.hex) }

    private var surfaceTokens: [ThemeTokenSpec] {
        [
            ThemeTokenSpec(id: "ground", label: "Window background", keyPath: \.ground, fallback: { ToolrollPalette.ground }),
            ThemeTokenSpec(id: "paper", label: "Cards & sidebar", keyPath: \.paper, fallback: { ToolrollPalette.paper }),
            ThemeTokenSpec(id: "raised", label: "Elevated surfaces", keyPath: \.raised, fallback: { ToolrollPalette.raised }),
            ThemeTokenSpec(id: "fill", label: "Input fields", keyPath: \.fill, fallback: { ToolrollPalette.field }),
            ThemeTokenSpec(id: "line", label: "Borders & dividers", keyPath: \.line, fallback: { ToolrollPalette.line }),
        ]
    }

    private var semanticTokens: [ThemeTokenSpec] {
        [
            ThemeTokenSpec(id: "ink", label: "Primary text", keyPath: \.ink, fallback: { ToolrollPalette.ink }),
            ThemeTokenSpec(id: "muted", label: "Secondary text", keyPath: \.muted, fallback: { ToolrollPalette.muted }),
            ThemeTokenSpec(id: "live", label: "Working indicator", keyPath: \.live, fallback: { ToolrollPalette.live }),
            ThemeTokenSpec(id: "success", label: "Done indicator", keyPath: \.success, fallback: { ToolrollPalette.success }),
            ThemeTokenSpec(id: "warning", label: "Needs attention", keyPath: \.warning, fallback: { ToolrollPalette.warning }),
            ThemeTokenSpec(id: "danger", label: "Failed / stop", keyPath: \.danger, fallback: { ToolrollPalette.danger }),
            ThemeTokenSpec(id: "selection", label: "Selection highlight", keyPath: \.selection, fallback: { ToolrollPalette.selection }),
            ThemeTokenSpec(id: "chat-bubble", label: "Chat bubble", keyPath: \.chatBubble, fallback: { ToolrollPalette.chatBubble }),
        ]
    }

    var body: some View {
        WorkspaceForm {
            AppearancePicker(themeEngine.appearance)

            Section("Studio presets") {
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 122), spacing: 10)], spacing: 10) {
                    ForEach(WorkspaceThemeStore.studioPresets) { preset in
                        let slug = WorkspaceThemeStore.sanitizeThemeSlug(preset.name)
                        let active = cfg.activeTheme == slug && themeEngine.appearance.value.palette == .system
                        presetCard(preset: preset, title: preset.name, selected: active) {
                            themeEngine.applyStudioPreset(preset)
                            statusMessage = "Applied \(preset.name)."
                        }
                    }
                }
                .padding(.vertical, 4)

                let userThemes = cfg.savedThemes.values
                    .filter { saved in
                        !WorkspaceThemeStore.studioPresets.contains {
                            WorkspaceThemeStore.sanitizeThemeSlug($0.name) == saved.name
                        }
                    }
                    .sorted { $0.name < $1.name }

                if !userThemes.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Your saved themes")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                        ForEach(userThemes) { saved in
                            let active = cfg.activeTheme == saved.name
                            HStack(spacing: 10) {
                                paletteDots(saved)
                                Text(saved.name)
                                    .font(.callout.weight(active ? .semibold : .regular))
                                    .foregroundStyle(ToolrollPalette.ink)
                                Spacer()
                                if active {
                                    Text("Active")
                                        .font(.caption)
                                        .foregroundStyle(ToolrollPalette.muted)
                                } else {
                                    Button("Apply") {
                                        themeEngine.selectCustomTheme(named: saved.name)
                                    }
                                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                                }
                                Button {
                                    themeEngine.deleteCustomTheme(named: saved.name)
                                } label: {
                                    Image(systemName: "trash")
                                        .font(.system(size: 11))
                                        .foregroundStyle(ToolrollPalette.muted)
                                }
                                .buttonStyle(.plain)
                                .help("Delete \(saved.name)")
                                .accessibilityLabel("Delete \(saved.name)")
                            }
                        }
                    }
                    .padding(.top, 4)
                }
            }

            Section("Custom accent & buttons") {
                HStack(spacing: 10) {
                    Text("Accent color")
                        .font(.callout)
                        .foregroundStyle(ToolrollPalette.ink)
                    Spacer()
                    HStack(spacing: 6) {
                        ForEach(Self.accentSwatches, id: \.hex) { swatch in
                            let selected = cfg.effectiveCustomPalette?.tint?.lowercased() == swatch.hex.lowercased()
                            Button {
                                themeEngine.setColorOverride(key: "tint", value: swatch.hex)
                            } label: {
                                Circle()
                                    .fill(Color(themeHex: swatch.hex) ?? ToolrollPalette.tint)
                                    .frame(width: 18, height: 18)
                                    .overlay {
                                        if selected {
                                            Circle().strokeBorder(Color.white, lineWidth: 2)
                                        }
                                    }
                            }
                            .buttonStyle(.plain)
                            .help(swatch.name)
                            .accessibilityLabel("\(swatch.name) accent")
                        }
                    }
                    ColorPicker("", selection: colorBinding(key: "tint", keyPath: \.tint, fallback: { ToolrollPalette.tint }), supportsOpacity: false)
                        .labelsHidden()
                        .accessibilityLabel("Custom accent color")
                    if cfg.colorOverrides?.tint != nil {
                        Button {
                            themeEngine.setColorOverride(key: "tint", value: nil)
                        } label: {
                            Image(systemName: "arrow.uturn.backward")
                                .font(.system(size: 11))
                        }
                        .buttonStyle(.plain)
                        .help("Reset accent")
                        .accessibilityLabel("Reset accent color")
                    }
                }

                Picker("Button shape", selection: Binding(
                    get: { cfg.effectiveCustomPalette?.buttons.shape.rawValue ?? "capsule" },
                    set: { themeEngine.setColorOverride(key: "buttons.shape", value: $0 == "capsule" ? nil : $0) }
                )) {
                    Text("Capsule").tag("capsule")
                    Text("Rounded").tag("rounded")
                    Text("Square").tag("square")
                }

                Picker("Button style", selection: Binding(
                    get: { cfg.effectiveCustomPalette?.buttons.style.rawValue ?? "solid" },
                    set: { themeEngine.setColorOverride(key: "buttons.style", value: $0 == "solid" ? nil : $0) }
                )) {
                    Text("Solid").tag("solid")
                    Text("Soft").tag("soft")
                    Text("Glass").tag("glass")
                }
            }

            Section("Unlimited custom palette") {
                DisclosureGroup("Customize every surface & color", isExpanded: $showCustomColors) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Surfaces")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                            .padding(.top, 4)
                        ForEach(surfaceTokens) { token in
                            tokenRow(token)
                        }

                        HairlineDivider()
                            .padding(.vertical, 2)

                        Text("Text & indicators")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                        ForEach(semanticTokens) { token in
                            tokenRow(token)
                        }

                        HairlineDivider()
                            .padding(.vertical, 2)

                        HStack(spacing: 8) {
                            TextField("Save as theme name…", text: $newThemeName)
                                .textFieldStyle(.roundedBorder)
                                .accessibilityLabel("New theme name")
                            Button("Save theme") {
                                let trimmed = newThemeName.trimmingCharacters(in: .whitespacesAndNewlines)
                                guard !trimmed.isEmpty else { return }
                                themeEngine.saveCurrentAsTheme(name: trimmed)
                                statusMessage = "Saved theme \"\(trimmed)\"."
                                newThemeName = ""
                            }
                            .buttonStyle(KitButtonStyle(.primary, compact: true))
                            .disabled(newThemeName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    }
                    .padding(.vertical, 4)
                }

                HStack(spacing: 8) {
                    Button {
                        let palette = cfg.effectiveCustomPalette ?? CustomThemePalette(
                            name: cfg.activeTheme,
                            base: themeEngine.appearance.value.scheme == "light" ? "light" : "dark",
                            paper: Self.hexString(from: ToolrollPalette.paper),
                            ground: Self.hexString(from: ToolrollPalette.ground),
                            raised: Self.hexString(from: ToolrollPalette.raised),
                            fill: Self.hexString(from: ToolrollPalette.field),
                            ink: Self.hexString(from: ToolrollPalette.ink),
                            muted: Self.hexString(from: ToolrollPalette.muted),
                            line: Self.hexString(from: ToolrollPalette.line),
                            live: Self.hexString(from: ToolrollPalette.live),
                            success: Self.hexString(from: ToolrollPalette.success),
                            warning: Self.hexString(from: ToolrollPalette.warning),
                            danger: Self.hexString(from: ToolrollPalette.danger),
                            tint: Self.hexString(from: ToolrollPalette.tint)
                        )
                        let toml = WorkspaceThemeStore.exportThemeTOML(palette)
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(toml, forType: .string)
                        statusMessage = "Copied theme TOML to clipboard."
                    } label: {
                        Label("Copy theme", systemImage: "doc.on.doc")
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))

                    Button {
                        let raw = NSPasteboard.general.string(forType: .string) ?? ""
                        if let imported = themeEngine.importThemeTOML(raw) {
                            statusMessage = "Imported \"\(imported.name)\"."
                        } else {
                            statusMessage = "Clipboard didn't contain a valid theme."
                        }
                    } label: {
                        Label("Import from clipboard", systemImage: "square.and.arrow.down")
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))

                    if cfg.colorOverrides != nil {
                        Spacer()
                        Button("Clear overrides") {
                            themeEngine.clearColorOverrides()
                            statusMessage = "Cleared custom color overrides."
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    }
                }

                if let statusMessage {
                    Text(statusMessage)
                        .font(.footnote)
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }

            Section("Layout & motion") {
                Picker("Sidebar position", selection: Binding(
                    get: { cfg.listSide },
                    set: { themeEngine.apply(listSide: $0) }
                )) {
                    Text("Left").tag("left")
                    Text("Right").tag("right")
                }

                Picker("Density", selection: Binding(
                    get: { cfg.density },
                    set: { themeEngine.apply(density: $0) }
                )) {
                    Text("Comfortable").tag("comfortable")
                    Text("Compact").tag("compact")
                }

                Toggle("Reduce motion", isOn: Binding(
                    get: { cfg.reducedMotion },
                    set: { themeEngine.apply(reducedMotion: $0) }
                ))
            }

            Section {
                Button("Reset appearance to defaults") {
                    themeEngine.resetAppearance()
                    statusMessage = "Appearance reset to defaults."
                }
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

    private func presetCard(preset: CustomThemePalette, title: String, selected: Bool, action: @escaping () -> Void) -> some View {
        let ground = preset.ground.flatMap(Color.init(themeHex:)) ?? ToolrollPalette.ground
        let paper = preset.paper.flatMap(Color.init(themeHex:)) ?? ToolrollPalette.paper
        let accent = preset.tint.flatMap(Color.init(themeHex:)) ?? ToolrollPalette.tint
        let ink = preset.ink.flatMap(Color.init(themeHex:)) ?? ToolrollPalette.ink
        return Button(action: action) {
            VStack(alignment: .leading, spacing: 6) {
                ZStack(alignment: .topLeading) {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(ground)
                        .frame(height: 52)
                    HStack(spacing: 4) {
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(paper)
                            .frame(width: 26, height: 40)
                        VStack(alignment: .leading, spacing: 5) {
                            RoundedRectangle(cornerRadius: 2, style: .continuous)
                                .fill(ink.opacity(0.65))
                                .frame(width: 44, height: 5)
                            RoundedRectangle(cornerRadius: 2, style: .continuous)
                                .fill(ink.opacity(0.28))
                                .frame(width: 30, height: 4)
                            Spacer(minLength: 0)
                            HStack(spacing: 4) {
                                Capsule().fill(accent).frame(width: 18, height: 5)
                                Circle().fill(preset.success.flatMap(Color.init(themeHex:)) ?? accent).frame(width: 5, height: 5)
                                Circle().fill(preset.warning.flatMap(Color.init(themeHex:)) ?? accent).frame(width: 5, height: 5)
                            }
                        }
                        .padding(6)
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        .background(paper, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                    }
                    .padding(6)
                }
                .overlay {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(selected ? ToolrollPalette.tint : ToolrollPalette.line.opacity(0.5), lineWidth: selected ? 1.75 : 0.75)
                }

                HStack(spacing: 4) {
                    if selected {
                        Image(systemName: "checkmark")
                            .font(.system(size: 10, weight: .bold))
                            .foregroundStyle(ToolrollPalette.tint)
                    }
                    Text(title)
                        .font(.system(size: 12, weight: selected ? .semibold : .regular))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(1)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func paletteDots(_ palette: CustomThemePalette) -> some View {
        HStack(spacing: 3) {
            ForEach([palette.ground, palette.paper, palette.tint].compactMap { $0 }, id: \.self) { hex in
                Circle()
                    .fill(Color(themeHex: hex) ?? ToolrollPalette.tint)
                    .frame(width: 10, height: 10)
                    .overlay(Circle().strokeBorder(Color.primary.opacity(0.2), lineWidth: 0.5))
            }
        }
    }

    private func tokenRow(_ token: ThemeTokenSpec) -> some View {
        let overrideHex = cfg.colorOverrides?[keyPath: token.keyPath]
        let effectiveHex = cfg.effectiveCustomPalette?[keyPath: token.keyPath]
        return HStack(spacing: 10) {
            Text(token.label)
                .font(.callout)
                .foregroundStyle(ToolrollPalette.ink)
            Spacer()
            if let hex = effectiveHex {
                Text(hex.uppercased())
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            ColorPicker("", selection: colorBinding(key: token.id, keyPath: token.keyPath, fallback: token.fallback), supportsOpacity: false)
                .labelsHidden()
                .accessibilityLabel(token.label)
            if overrideHex != nil {
                Button {
                    themeEngine.setColorOverride(key: token.id, value: nil)
                } label: {
                    Image(systemName: "arrow.uturn.backward")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                .buttonStyle(.plain)
                .help("Reset \(token.label)")
                .accessibilityLabel("Reset \(token.label)")
            }
        }
    }

    private func colorBinding(
        key: String,
        keyPath: KeyPath<CustomThemePalette, String?>,
        fallback: @escaping () -> Color
    ) -> Binding<Color> {
        Binding(
            get: {
                if let hex = cfg.effectiveCustomPalette?[keyPath: keyPath], let color = Color(themeHex: hex) {
                    return color
                }
                return fallback()
            },
            set: { newColor in
                if let hex = Self.hexString(from: newColor) {
                    themeEngine.setColorOverride(key: key, value: hex)
                }
            }
        )
    }

    private static func hexString(from color: Color) -> String? {
        guard let nsColor = NSColor(color).usingColorSpace(.sRGB) else { return nil }
        let r = max(0, min(255, Int((nsColor.redComponent * 255).rounded())))
        let g = max(0, min(255, Int((nsColor.greenComponent * 255).rounded())))
        let b = max(0, min(255, Int((nsColor.blueComponent * 255).rounded())))
        return String(format: "#%02x%02x%02x", r, g, b)
    }
}
