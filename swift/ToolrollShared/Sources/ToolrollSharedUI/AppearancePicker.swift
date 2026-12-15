import SwiftUI
import ToolrollShared

public extension AppearancePreference {
    var palette: Theme { Theme(rawValue: theme) ?? .system }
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
        return Self(theme: Theme(rawValue: theme)?.rawValue ?? "system",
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
    #if os(macOS)
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollThemedSurfaces) private var usesSurfaces
    #endif
    private let model: AppearanceModel
    @FocusState private var focused: Theme?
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
            Picker("Accent", selection: Binding(get: { model.value.accentChoice.rawValue },
                                                 set: { field(\.accent).wrappedValue = $0 })) {
                Text("System").tag("system")
                if model.value.palette == .system { Text("Ink").tag("ink") }
                else { Text("Theme").tag("theme") }
            }.id("accent")
        }
        .listRowBackground(rowBackground)
        Section("Theme") {
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 128), spacing: 12)], spacing: 16) {
                ForEach(Theme.allCases, id: \.self) { theme in
                    let selected = model.value.palette == theme
                    Button { select(theme) } label: {
                        VStack(spacing: 6) {
                            ThemeSample(colors: theme.colors)
                            HStack(spacing: 4) {
                                if selected { Image(systemName: "checkmark") }
                                Text(theme.name).fontWeight(selected ? .semibold : .regular)
                            }.font(.subheadline)
                        }.contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .focused($focused, equals: theme)
                    .onKeyPress(keys: [.leftArrow, .rightArrow, .upArrow, .downArrow, .space, .return]) { press in
                        if press.key == .return || press.key == .space {
                            select(theme)
                        } else if let index = Theme.allCases.firstIndex(of: theme) {
                            let step = press.key == .leftArrow || press.key == .upArrow ? -1 : 1
                            let count = Theme.allCases.count
                            focused = Theme.allCases[(index + step + count) % count]
                        }
                        return .handled
                    }
                    .accessibilityLabel(theme.name)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }.id("palette")
        }
        .listRowBackground(rowBackground)
        if let problem = model.problem {
            HStack {
                Text(problem)
                Spacer()
                if model.canRetry { Button("Try again") { model.tryAgain() } }
            }
            .listRowBackground(rowBackground)
        }
    }
}

private struct ThemeSample: View {
    let colors: ThemeColors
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
        }.padding(12).background(colors.terminalBackground, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard))
    }
}

public struct CustomizeLook: View {
    #if os(macOS)
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollThemedSurfaces) private var usesSurfaces
    #endif
    private let model: AppearanceModel
    public init(_ model: AppearanceModel) { self.model = model }
    public var body: some View {
        let themed = model.value.palette != .system
        let surface = model.value.palette.colors.surfaceWindow
        VStack(spacing: 0) {
            Text("Customize the look").font(.title2.bold()).padding()
            #if os(iOS)
            if themed {
                Form { AppearancePicker(model) }
                    .formStyle(.grouped)
                    .scrollContentBackground(.hidden)
                    .background(surface)
            } else {
                Form { AppearancePicker(model) }.formStyle(.grouped)
            }
            #else
            Form { AppearancePicker(model) }.formStyle(.grouped)
                .scrollContentBackground(usesSurfaces ? .hidden : .automatic)
            #endif
            HStack {
                Button("Later") { model.later() }
                Spacer()
                Button("Continue") { model.change(model.value, finish: true) }.keyboardShortcut(.defaultAction)
            }.padding()
        }
        #if os(iOS)
        .background { if themed { surface.ignoresSafeArea() } }
        #else
        .background { if usesSurfaces { colors.surfaceWindow } }
        #endif
        .disabled(model.finishing)
        .preferredColorScheme(model.value.colorScheme)
        .interactiveDismissDisabled()
        #if os(macOS)
        .frame(width: 540, height: 550)
        #endif
    }
}

public extension EnvironmentValues {
    @Entry var toolrollInterface: InterfaceStyle = .glass
}
