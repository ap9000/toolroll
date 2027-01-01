import SwiftUI
import ToolrollShared

public extension Theme {
    var usesInsetCanvas: Bool { self == .slateGlass || self == .obsidianInk }
}

public extension AppearancePreference {
    static func resolvedTheme(_ raw: String) -> Theme {
        if let exact = Theme(rawValue: raw) { return exact }
        switch raw {
        case "apricot-press": return .flexoki
        case "orchard-blush": return .rosePine
        default: return .system
        }
    }

    var palette: Theme { Self.resolvedTheme(theme) }
    var colorScheme: ColorScheme? { scheme == "dark" ? .dark : scheme == "light" ? .light : nil }
    var accentChoice: Theme.Accent {
        if accent == "system" { return .system }
        if palette == .system { return accent == "ink" ? .ink : .system }
        return .theme
    }
    var action: Color { accentChoice == .system ? DesignTokens.tintAction : palette.accent(accentChoice) }
    func style(reduced: Bool) -> InterfaceStyle { reduced || interface == "classic" ? .classic : .glass }

    mutating func select(_ choice: Theme) {
        guard theme != choice.rawValue else { return }
        theme = choice.rawValue
        if accent != "system" { accent = "auto" }
    }

    static func legacy(theme: String, glass: Bool) -> Self {
        let scheme = theme == "high-contrast" ? "dark" : theme
        return Self(theme: resolvedTheme(theme).rawValue,
                    scheme: ["light", "dark"].contains(scheme) ? scheme : "auto",
                    interface: glass ? "glass" : "classic")
    }
}

@MainActor @Observable
public final class AppearanceModel {
    public typealias Exchange = @MainActor (AppearancePreference?, Bool) async throws -> AppearancePreference
    public private(set) var value = AppearancePreference()
    public private(set) var problem: String?
    public private(set) var customizing = false
    public private(set) var finishing = false
    private var original = AppearancePreference()
    private var session: String?
    private var sequence = 0
    private var writer: Task<Void, Never>?
    private var exchange: Exchange?
    private var retry: (() -> Void)?

    public init() {}

    public func connect(session key: String, legacy: AppearancePreference? = nil, firstRun: Bool,
                        exchange: @escaping Exchange) async {
        if session != key {
            sequence += 1
            writer?.cancel()
            writer = nil
            retry = nil
            problem = nil
            session = key
            value = legacy ?? AppearancePreference()
            customizing = false
            finishing = false
        } else if writer != nil || customizing || retry != nil { return }
        self.exchange = exchange
        sequence += 1
        let started = sequence
        do {
            var choice = try await exchange(nil, false)
            guard started == sequence, !Task.isCancelled else { return }
            if !choice.saved, let legacy { choice = try await exchange(legacy, true) }
            guard started == sequence, !Task.isCancelled else { return }
            value = choice
            original = choice
            customizing = firstRun && !choice.saved
            problem = nil
        } catch {
            guard started == sequence, !Task.isCancelled else { return }
            problem = "Couldn’t load appearance."
            retry = { [weak self] in
                self?.retry = nil
                Task { await self?.connect(session: key, legacy: legacy, firstRun: firstRun, exchange: exchange) }
            }
        }
    }

    public func preview(_ choice: AppearancePreference) {
        value = choice
        problem = nil
    }

    public func change(_ choice: AppearancePreference, finish: Bool = false) {
        value = choice
        guard !customizing || finish else { return }
        guard let exchange else { problem = "Connect to save appearance."; return }
        problem = nil
        retry = nil
        finishing = finish
        sequence += 1
        let started = sequence
        let previous = writer
        writer = Task { [weak self] in
            await previous?.value
            guard let self, self.sequence == started, !Task.isCancelled else { return }
            defer {
                if started == self.sequence { self.writer = nil; self.finishing = false }
            }
            do {
                let saved = try await exchange(choice, false)
                guard started == self.sequence else { return }
                self.value = saved
                self.customizing = false
            } catch {
                guard started == self.sequence else { return }
                self.problem = "Couldn’t save appearance."
                self.retry = { [weak self] in self?.change(choice, finish: finish) }
            }
        }
    }

    public var canRetry: Bool { retry != nil }
    public func tryAgain() { retry?() }
    public func later() {
        // A failed sync must never trap someone in the optional setup sheet.
        customizing = false
        change(original, finish: true)
    }
}

public struct AppearancePicker: View {
    public enum GridMove: Sendable {
        case left, right, up, down
    }

    public nonisolated static func gridColumnCount(for width: CGFloat, minimumItemWidth: CGFloat = 128, spacing: CGFloat = 12) -> Int {
        guard width > 0 else { return 1 }
        return max(1, Int(((width + spacing) / (minimumItemWidth + spacing)).rounded(.down)))
    }

    public nonisolated static func nextThemeIndex(current: Int, count: Int, columns: Int, move: GridMove) -> Int {
        guard count > 0 else { return 0 }
        let safeCurrent = max(0, min(current, count - 1))
        let cols = max(1, columns)
        switch move {
        case .left:
            return (safeCurrent - 1 + count) % count
        case .right:
            return (safeCurrent + 1) % count
        case .down:
            let next = safeCurrent + cols
            return next < count ? next : safeCurrent % cols
        case .up:
            if safeCurrent >= cols { return safeCurrent - cols }
            let col = safeCurrent % cols
            let lastRowStart = ((count - 1) / cols) * cols
            let target = lastRowStart + col
            return target < count ? target : max(0, target - cols)
        }
    }

    #if os(macOS)
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollThemedSurfaces) private var usesSurfaces
    #endif
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    private let model: AppearanceModel
    @FocusState private var focused: Theme?
    @State private var gridColumns = 3
    public init(_ model: AppearanceModel) { self.model = model }

    private func select(_ theme: Theme) {
        var next = model.value
        next.select(theme)
        model.change(next)
    }

    private func field(_ key: WritableKeyPath<AppearancePreference, String>) -> Binding<String> {
        Binding(get: { model.value[keyPath: key] }, set: {
            var value = model.value
            value[keyPath: key] = $0
            model.change(value)
        })
    }

    public var body: some View {
        let rowBackground: Color? = {
            #if os(iOS)
            return model.value.palette == .system ? nil : model.value.palette.colors.surfaceCell
            #else
            return usesSurfaces ? colors.surfaceCell : nil
            #endif
        }()
        let pickerTint: Color = model.value.accentChoice == .system
            ? DesignTokens.textWorking
            : model.value.palette.colors.tint
        Section {
            Picker("Color scheme", selection: field(\.scheme)) {
                Text("Auto").tag("auto")
                Text("Light").tag("light")
                Text("Dark").tag("dark")
            }.id("theme")
            Picker("Interface style", selection: field(\.interface)) {
                Text("Glass").tag("glass")
                Text("Classic").tag("classic")
            }.id("interface")
            if reduceTransparency && model.value.interface == "glass" {
                Text("Reduce Transparency is on, so surfaces use Classic until you turn it off.")
                    .font(DesignTokens.typeFootnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Picker("Accent", selection: Binding(get: { model.value.accentChoice.rawValue },
                                                 set: { field(\.accent).wrappedValue = $0 })) {
                Text("System").tag("system")
                if model.value.palette == .system { Text("Ink").tag("ink") }
                else { Text("Theme").tag("theme") }
            }.id("accent")
        }
        .tint(pickerTint)
        .listRowBackground(rowBackground)
        Section("Theme") {
            ThemeLivePreview(
                palette: model.value.palette,
                accent: model.value.action
            )
            .padding(.vertical, 4)

            LazyVGrid(columns: [GridItem(.adaptive(minimum: 128), spacing: 12)], spacing: 16) {
                ForEach(Theme.allCases, id: \.self) { theme in
                    let selected = model.value.palette == theme
                    let isFocused = focused == theme
                    Button { select(theme) } label: {
                        VStack(spacing: 6) {
                            ThemeSample(colors: theme.colors, selected: selected)
                                .overlay {
                                    if isFocused {
                                        RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                                            .strokeBorder(DesignTokens.focus, lineWidth: 2.5)
                                    } else if selected {
                                        RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                                            .strokeBorder(theme.colors.tint, lineWidth: 2)
                                    }
                                }
                                .accessibilityHidden(true)
                            Text(theme.name)
                                .multilineTextAlignment(.center)
                                .fixedSize(horizontal: false, vertical: true)
                                .font(.subheadline)
                                .fontWeight(selected ? .semibold : .regular)
                                .foregroundStyle(selected ? DesignTokens.textPrimary : DesignTokens.textSecondaryOpaque)
                        }.contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focused($focused, equals: theme)
                    .onKeyPress(keys: [.leftArrow, .rightArrow, .upArrow, .downArrow, .space, .return]) { press in
                        if press.key == .return || press.key == .space {
                            select(theme)
                        } else if let index = Theme.allCases.firstIndex(of: theme) {
                            let move: GridMove = switch press.key {
                            case .leftArrow: .left
                            case .rightArrow: .right
                            case .upArrow: .up
                            default: .down
                            }
                            let next = Self.nextThemeIndex(
                                current: index,
                                count: Theme.allCases.count,
                                columns: gridColumns,
                                move: move
                            )
                            focused = Theme.allCases[next]
                        }
                        return .handled
                    }
                    .accessibilityLabel(theme.name)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .onGeometryChange(for: Int.self) { proxy in
                Self.gridColumnCount(for: proxy.size.width)
            } action: { gridColumns = $0 }
            .id("palette")
        }
        .listRowBackground(rowBackground)
        if let problem = model.problem {
            Section {
                HStack {
                    Text(problem)
                        .foregroundStyle(DesignTokens.statusFailed)
                    Spacer()
                    if model.canRetry { Button("Try again") { model.tryAgain() } }
                }
            }
            .listRowBackground(rowBackground)
        }
    }
}

private struct ThemeLivePreview: View {
    let palette: Theme
    let accent: Color
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let colors = palette.colors
        let env = EnvironmentValues()
        let pair = colors.buttons.pair(.primary, accent: accent, cell: colors.surfaceCell, in: {
            var e = env
            e.colorScheme = scheme
            return e
        }())
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                Circle()
                    .fill(colors.surfaceRaised)
                    .frame(width: 28, height: 28)
                    .overlay {
                        ActiveWorkRing(size: 32, lineWidth: 1.5, color: DesignTokens.statusWorking)
                    }
                    .overlay {
                        Image(systemName: "sparkles")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(colors.tint)
                    }
                VStack(alignment: .leading, spacing: 2) {
                    Text("Refresh cookie policy")
                        .font(DesignTokens.typeFootnote.weight(.semibold))
                        .foregroundStyle(DesignTokens.textPrimary)
                        .lineLimit(1)
                    HStack(spacing: 4) {
                        Text("api-gateway ·")
                            .foregroundStyle(DesignTokens.textSecondaryOpaque)
                        Text("Plan ready")
                            .fontWeight(.medium)
                            .foregroundStyle(DesignTokens.textNeeds)
                    }
                    .font(DesignTokens.typeCaption)
                }
                Spacer(minLength: 4)
                Text("Approve")
                    .font(DesignTokens.typeCaption.weight(.semibold))
                    .foregroundStyle(pair.text)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(pair.fill, in: Capsule())
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.usesInsetCanvas && scheme == .dark ? colors.surfaceCell : colors.surfaceWindow,
                    in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Preview of \(palette.name) theme")
    }
}

private struct ThemeSample: View {
    let colors: ThemeColors
    var selected: Bool = false
    var body: some View {
        VStack(spacing: 12) {
            HStack(spacing: 6) {
                Text("Aa").font(.title2.bold()).foregroundStyle(colors.tint)
                Spacer(minLength: 0)
                Text("~/").font(.body.monospaced()).foregroundStyle(colors.terminalForeground)
                    .padding(4).background(colors.terminalSelection, in: RoundedRectangle(cornerRadius: 4))
                Rectangle().fill(colors.terminalCursor).frame(width: 10, height: 20)
            }
            HStack(spacing: 0) {
                ForEach(0..<16, id: \.self) { index in Rectangle().fill(colors.terminalAnsi[index]) }
            }.frame(height: 12)
        }
        .padding(12)
        .background(colors.terminalBackground, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard))
        .overlay(alignment: .topTrailing) {
            if selected {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(colors.tint)
                    .background(Circle().fill(colors.surfaceCell).padding(1))
                    .offset(x: 5, y: -5)
            }
        }
    }
}

public struct CustomizeLook: View {
    #if os(macOS)
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollThemedSurfaces) private var usesSurfaces
    #endif
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    private let model: AppearanceModel
    public init(_ model: AppearanceModel) { self.model = model }
    public var body: some View {
        let themed = model.value.palette != .system
        let surface = model.value.palette.colors.surfaceWindow
        VStack(spacing: 0) {
            Text("Customize the look")
                .font(DesignTokens.typeTitle2)
                .accessibilityAddTraits(.isHeader)
                .padding()
            #if os(iOS)
            Form { AppearancePicker(model) }
                .formStyle(.grouped)
                .scrollContentBackground(themed ? .hidden : .automatic)
                .background { if themed { surface } }
            #else
            Form { AppearancePicker(model) }.formStyle(.grouped)
                .scrollContentBackground(usesSurfaces ? .hidden : .automatic)
            #endif
            HStack {
                Button("Skip") { model.later() }
                    .keyboardShortcut(.cancelAction)
                Spacer()
                Button {
                    model.change(model.value, finish: true)
                } label: {
                    if model.finishing {
                        HStack(spacing: DesignTokens.spaceSm) {
                            ProgressView()
                                .controlSize(.small)
                                .accessibilityLabel("Saving appearance")
                            Text("Saving…")
                        }
                    } else {
                        Text("Continue")
                    }
                }
                .buttonStyle(.borderedProminent)
                .keyboardShortcut(.defaultAction)
            }.padding()
        }
        #if os(iOS)
        .background { if themed { surface.ignoresSafeArea() } }
        #else
        .background { if usesSurfaces { colors.surfaceWindow } }
        #endif
        .disabled(model.finishing)
        .preferredColorScheme(model.value.colorScheme)
        .environment(\.toolrollInterface, model.value.style(reduced: reduceTransparency))
        .tint(model.value.palette.accent(model.value.accentChoice))
        .interactiveDismissDisabled()
        #if os(macOS)
        .frame(width: 540, height: 550)
        #endif
    }
}

public extension EnvironmentValues {
    @Entry var toolrollInterface: InterfaceStyle = .glass
}
