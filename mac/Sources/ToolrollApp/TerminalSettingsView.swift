import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct TerminalSettingsView: View {
    let store: WorkbenchStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(TerminalEngine.preferenceKey) private var engine = TerminalEngine.preferred
    @State private var settings = TerminalSettings.load()
    @ScaledMetric private var themeWidth: CGFloat = 172
    @State private var spacing = false
    @State private var advanced = false
    @State private var resetting = false
    @State private var review: TerminalImportReview?
    @State private var problem: String?

    private static let fonts: [String] = {
        var sample = TerminalSettings()
        let preferred = sample.validated().fontFamily
        let faces = NSFontManager.shared.availableFontNames(with: .fixedPitchFontMask) ?? []
        let installed = Set(faces.compactMap { NSFont(name: $0, size: sample.fontSize)?.familyName })
        let families = installed.filter { family in
            sample.fontFamily = family
            return family != preferred && sample.validated().fontFamily == family
        }
        return [preferred] + families.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    }()

    private var selection: Binding<TerminalSettings> {
        Binding(get: { settings }, set: { save($0) })
    }

    private func save(_ value: TerminalSettings) {
        do {
            try value.save()
            settings = TerminalSettings.load()
        } catch {
            problem = "Couldn’t save terminal settings. Try again."
        }
    }

    var body: some View {
        let motion: Animation? = reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion
            ? nil : .easeOut(duration: DesignTokens.motionQuick)
        let pairWidth = themeWidth * 2 + DesignTokens.spaceMd
        WorkspaceForm {
            if engine == .ghostty {
                Section {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .top, spacing: DesignTokens.spaceMd) {
                            themeChoices
                        }
                        .frame(minWidth: pairWidth, idealWidth: pairWidth, maxWidth: .infinity)
                        VStack(spacing: DesignTokens.spaceLg) { themeChoices }
                    }
                    fontControls
                    DisclosureGroup("Spacing and ligatures", isExpanded: $spacing.animation(motion)) {
                        spacingControls
                    }
                }
            }
            Section {
                if engine == .ghostty {
                    cursorControls
                    Toggle("Copy on select", isOn: selection.copyOnSelect)
                    Picker("Bell", selection: selection.bell) {
                        ForEach(TerminalSettings.Bell.allCases, id: \.self) { bell in
                            Text(bell.label).tag(bell)
                        }
                    }
                } else {
                    Text("For more settings, choose Ghostty in Advanced.")
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Picker("Option key", selection: selection.optionAsMeta) {
                    ForEach(TerminalOptionAsMeta.allCases, id: \.self) { option in
                        Text(option.label).tag(option)
                    }
                }
            }
            Section {
                DisclosureGroup("Advanced", isExpanded: $advanced.animation(motion)) {
                    if engine == .ghostty {
                        scrollback
                    }
                    TerminalEngineSettings(engine: $engine)
                    if engine == .ghostty {
                        Button("Import from Ghostty…", action: chooseFile)
                    }
                    Button("Reset terminal settings…") { resetting = true }
                        .disabled(settings == TerminalSettings().validated())
                }
                if !store.terminalsAwaitingReconnect.isDisjoint(with: store.visibleTerminalIds) {
                    Button("Reconnect open terminals") { Task { await store.reconnectTerminals() } }
                }
            }
        }
        .onChange(of: engine) { _, _ in store.terminalEngineChanged() }
        .alert("Reset terminal settings?", isPresented: $resetting) {
            Button("Cancel", role: .cancel) {}
            Button("Reset", role: .destructive) { save(TerminalSettings()) }
        } message: {
            Text("Restore all terminal defaults, including both themes and the Option key. The engine won’t change.")
        }
        .sheet(item: $review) { proposal in
            TerminalImportSheet(review: proposal, cancel: { review = nil }) {
                review = nil
                do {
                    try proposal.apply()
                } catch {
                    problem = error.localizedDescription
                }
                settings = TerminalSettings.load()
            }
        }
        .alert("Terminal settings", isPresented: Binding(
            get: { problem != nil }, set: { if !$0 { problem = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(problem ?? "")
        }
    }

    private func chooseFile() {
        let panel = NSOpenPanel()
        panel.title = "Choose a Ghostty config file"
        panel.prompt = "Preview"
        panel.showsHiddenFiles = true
        panel.resolvesAliases = false
        panel.canChooseDirectories = false
        panel.canCreateDirectories = false
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            review = try TerminalImportReview(file: url, over: settings)
        } catch {
            problem = error.localizedDescription
        }
    }

    @ViewBuilder private var themeChoices: some View {
        TerminalThemeChoice(dark: false, settings: selection)
        TerminalThemeChoice(dark: true, settings: selection)
    }

    @ViewBuilder private var fontControls: some View {
        Picker("Font", selection: selection.fontFamily) {
            if !Self.fonts.contains(settings.fontFamily) {
                Text(settings.fontFamily).tag(settings.fontFamily)
            }
            ForEach(Self.fonts, id: \.self) { family in Text(family).tag(family) }
        }
        amount("Size", selection.fontSize, in: 10...24, step: 0.5, label: "\(settings.fontSize.formatted()) pt")
    }

    @ViewBuilder private var spacingControls: some View {
        amount("Extra line height", selection.lineHeightPercent, in: 0...50, label: "\(settings.lineHeightPercent)%")
        amount("Horizontal padding", selection.paddingX, in: 0...32, label: "\(settings.paddingX) pt")
        amount("Vertical padding", selection.paddingY, in: 0...32, label: "\(settings.paddingY) pt")
        Toggle("Ligatures", isOn: selection.ligatures)
    }

    private func amount<T: Strideable>(
        _ name: String, _ value: Binding<T>, in range: ClosedRange<T>, step: T.Stride = 1, label: String
    ) -> some View {
        LabeledContent(name) {
            HStack(spacing: DesignTokens.spaceSm) {
                Text(label).monospacedDigit().accessibilityHidden(true)
                Stepper(name, value: value, in: range, step: step)
                    .labelsHidden()
                    .accessibilityValue(label)
            }
        }
    }

    private var scrollback: some View {
        let sizes = [4, 8, 16, 32].map { $0 << 20 }
        return Picker("Scrollback", selection: selection.scrollbackBytes) {
            if !sizes.contains(settings.scrollbackBytes) {
                Text(settings.scrollbackLabel).tag(settings.scrollbackBytes)
            }
            ForEach(sizes, id: \.self) { size in
                Text("\(size >> 20) MB").tag(size)
            }
        }
    }

    @ViewBuilder private var cursorControls: some View {
        Picker("Cursor", selection: selection.cursor) {
            ForEach(TerminalSettings.Cursor.allCases, id: \.self) { cursor in
                Text(cursor.rawValue.capitalized).tag(cursor)
            }
        }
        .pickerStyle(.segmented)
        if reduceMotion {
            LabeledContent("Blink cursor", value: "Off with Reduce Motion")
        } else {
            Toggle("Blink cursor", isOn: selection.blink)
        }
    }
}

struct TerminalEngineSettings: View {
    @Binding var engine: TerminalEngine

    var body: some View {
        Picker("Engine", selection: $engine) {
            Text("Ghostty").tag(TerminalEngine.ghostty)
            Text("SwiftTerm").tag(TerminalEngine.swiftTerm)
        }
    }
}

private extension TerminalOptionAsMeta {
    var label: String {
        switch self {
        case .left: "Left as Meta"
        case .right: "Right as Meta"
        case .both: "Both as Meta"
        case .off: "Standard"
        }
    }
}

private extension TerminalSettings.Bell {
    var label: String {
        switch self {
        case .off: "Off"
        case .visual: "Visual"
        case .visualAndSound: "Visual and sound"
        }
    }
}

extension TerminalSettings {
    fileprivate var scrollbackLabel: String {
        let mib = 1 << 20
        if scrollbackBytes % mib == 0 { return "\(scrollbackBytes / mib) MB" }
        return "\(scrollbackBytes.formatted()) bytes"
    }

    private static let lightNames = themeNames(dark: false).sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    private static let darkNames = themeNames(dark: true).sorted { $0.localizedStandardCompare($1) == .orderedAscending }

    func themeName(dark: Bool) -> String {
        let name = dark ? darkTheme : lightTheme
        guard useGhosttyTheme, Self.lightNames.contains(name) || Self.darkNames.contains(name) else { return "" }
        return name
    }

    func choices(dark: Bool) -> [String] {
        let names = dark ? Self.darkNames : Self.lightNames
        let selected = themeName(dark: dark)
        return selected.isEmpty || names.contains(selected) ? names : [selected] + names
    }

    func choosing(_ name: String, dark: Bool) -> Self {
        var next = self
        next.lightTheme = dark ? themeName(dark: false) : name
        next.darkTheme = dark ? name : themeName(dark: true)
        next.useGhosttyTheme = !next.lightTheme.isEmpty || !next.darkTheme.isEmpty
        return next
    }
}

private struct TerminalThemeChoice: View {
    let dark: Bool
    @Binding var settings: TerminalSettings

    var body: some View {
        let title = dark ? "Dark" : "Light"
        let selected = Binding(
            get: { settings.themeName(dark: dark) },
            set: { settings = settings.choosing($0, dark: dark) }
        )
        let name = selected.wrappedValue.isEmpty ? "Follow Toolroll" : selected.wrappedValue
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            TerminalSample(settings: settings, dark: dark)
            HStack(spacing: DesignTokens.spaceSm) {
                Text(title).fixedSize().accessibilityHidden(true)
                Spacer(minLength: 0)
                Menu {
                    Picker(title, selection: selected) {
                        Text("Follow Toolroll").tag("")
                        Divider()
                        ForEach(settings.choices(dark: dark), id: \.self) { choice in
                            Text(choice).tag(choice)
                        }
                    }
                    .pickerStyle(.inline)
                } label: {
                    Text(name).lineLimit(1).truncationMode(.middle)
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.visible)
                .fixedSize(horizontal: name.count < 18, vertical: true)
                .help(name)
                .accessibilityLabel("\(title) theme")
                .accessibilityValue(name)
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity)
    }
}

private struct TerminalSample: View {
    let settings: TerminalSettings
    let dark: Bool

    var body: some View {
        let theme = settings.resolvedTheme(terminalTheme(scheme: dark ? .dark : .light, settings: settings))
        let font = NSFontManager.shared.font(withFamily: settings.fontFamily, traits: [], weight: 5,
                                             size: settings.fontSize)
            ?? NSFont.monospacedSystemFont(ofSize: settings.fontSize, weight: .regular)
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            ViewThatFits(in: .horizontal) {
                prompt("~/Projects", theme: theme)
                prompt("~/src", theme: theme)
                prompt("~", theme: theme)
            }
            .font(Font(font))
            .frame(height: DesignTokens.space4xl)
            HStack(spacing: 0) {
                ForEach(theme.ansiPalette.indices, id: \.self) { index in
                    theme.ansiPalette[index].color
                }
            }
            .frame(height: DesignTokens.spaceSm)
            .clipShape(Capsule())
        }
        .padding(DesignTokens.spaceMd)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(theme.background.color, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd))
        .accessibilityHidden(true)
    }

    private func prompt(_ path: String, theme: TerminalSurfaceTheme) -> some View {
        let foreground = theme.foreground.readable(on: theme.background)
        let selected = (theme.selectionText ?? theme.foreground).readable(on: theme.selection)
        return HStack(spacing: 0) {
            Text(path).foregroundStyle(selected).background(theme.selection.color)
            Text(" % ").foregroundStyle(foreground)
            Text(" ").hidden().overlay(alignment: .bottomLeading) {
                theme.cursor.readable(on: theme.background, minimum: 4.6)
                    .frame(width: settings.cursor == .bar ? 2 : nil, height: settings.cursor == .underline ? 2 : nil)
            }
        }
        .fixedSize()
    }
}

private extension TerminalSurfaceRGB {
    var color: Color { Color(.sRGB, red: r, green: g, blue: b) }
    var luminance: Double { ToolrollColor.relativeLuminance(r: r, g: g, b: b) }

    func readable(on background: Self, minimum: Double = 4.5) -> Color {
        let ground = background.luminance
        let ink = luminance
        if (max(ink, ground) + 0.05) / (min(ink, ground) + 0.05) >= minimum { return color }
        let target = ground > 0.179 ? 0.0 : 1.0
        func shade(_ amount: Double) -> Self {
            Self(r: r + (target - r) * amount, g: g + (target - g) * amount, b: b + (target - b) * amount)
        }
        var low = 0.0
        var high = 1.0
        for _ in 0..<12 {
            let mid = (low + high) / 2
            let value = shade(mid).luminance
            if (max(value, ground) + 0.05) / (min(value, ground) + 0.05) >= minimum {
                high = mid
            } else {
                low = mid
            }
        }
        return shade(high).color
    }
}

struct TerminalImportReview: Identifiable {
    struct Row: Identifiable {
        let id: String
        let value: String
    }

    let id = UUID()
    private let base: TerminalSettings
    private let result: GhosttyConfigImporter
    let rows: [Row]
    var ignored: [String] { result.ignored }

    @MainActor
    init(file: URL, over base: TerminalSettings) throws {
        self.base = base
        let preview = try GhosttyConfigImporter.preview(file, over: base)
        result = preview
        let s = preview.settings
        var values = [Row]()
        func add(_ key: String, _ title: String, _ value: String) {
            if preview.imported[key] != nil {
                values.append(Row(id: title, value: value))
            }
        }
        add("font-family", "Font", s.fontFamily)
        add("font-size", "Size", "\(s.fontSize.formatted()) pt")
        add("font-feature", "Ligatures", s.ligatures ? "On" : "Off")
        add("adjust-cell-height", "Extra line height", "\(s.lineHeightPercent)%")
        add("window-padding-x", "Horizontal padding", "\(s.paddingX) pt")
        add("window-padding-y", "Vertical padding", "\(s.paddingY) pt")
        add("theme", "Light theme", s.lightTheme)
        add("theme", "Dark theme", s.darkTheme)
        add("cursor-style", "Cursor", s.cursor.rawValue.capitalized)
        add("cursor-style-blink", "Blink cursor", s.blink ? "On" : "Off")
        add("copy-on-select", "Copy on select", s.copyOnSelect ? "On" : "Off")
        add("bell-features", "Bell", s.bell.label)
        add("macos-option-as-alt", "Option key", s.optionAsMeta.label)
        add("scrollback-limit", "Scrollback", s.scrollbackLabel)
        rows = values
    }

    enum Failure: LocalizedError {
        case changed
        var errorDescription: String? { "Terminal settings changed. Choose the file again to review the changes." }
    }

    @MainActor
    func apply(to defaults: UserDefaults = .standard) throws {
        guard !rows.isEmpty else { return }
        guard TerminalSettings.load(from: defaults) == base, result.settings.validated() == result.settings else {
            throw Failure.changed
        }
        try result.settings.save(to: defaults)
    }
}

struct TerminalImportSheet: View {
    let review: TerminalImportReview
    let cancel: () -> Void
    let apply: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceLg) {
            Text("Import from Ghostty")
                .font(DesignTokens.typeTitle2)
                .accessibilityAddTraits(.isHeader)
            ScrollView {
                VStack(alignment: .leading, spacing: DesignTokens.spaceLg) {
                    if review.rows.isEmpty {
                        Text("No supported settings in this file.")
                    } else {
                        VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
                            Text("Will import").font(DesignTokens.typeHeadline).accessibilityAddTraits(.isHeader)
                            ForEach(review.rows) { row in
                                HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceMd) {
                                    Text(row.id).foregroundStyle(.secondary)
                                    Spacer(minLength: 0)
                                    Text(row.value)
                                        .multilineTextAlignment(.trailing)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                                .accessibilityElement(children: .combine)
                            }
                        }
                        .padding(DesignTokens.spaceLg)
                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup, style: .continuous))
                    }
                    if !review.ignored.isEmpty {
                        LazyVStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                            Text("Ignored").font(DesignTokens.typeHeadline).accessibilityAddTraits(.isHeader)
                            ForEach(review.ignored, id: \.self) { key in
                                Text(verbatim: key)
                                    .font(DesignTokens.typeMono)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .padding(.horizontal, DesignTokens.spaceLg)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            HStack {
                Spacer()
                if review.rows.isEmpty {
                    Button("Done", action: cancel).keyboardShortcut(.cancelAction)
                } else {
                    Button("Cancel", action: cancel).keyboardShortcut(.cancelAction)
                    Button("Apply", action: apply)
                        .keyboardShortcut(.defaultAction)
                        .buttonStyle(.borderedProminent)
                }
            }
        }
        .padding(DesignTokens.spaceXl)
        .frame(minWidth: 360, idealWidth: 460, minHeight: 300, idealHeight: 460)
        .background(ToolrollPalette.ground)
    }
}
