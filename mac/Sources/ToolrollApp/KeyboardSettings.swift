import SwiftUI
import ToolrollCore

extension WorkbenchStore {
    private var shortcutScope: String {
        let profile = activeProfile
        return "toolroll.shortcuts.\(profile.origin.count).\(profile.origin).\(profile.account)"
    }

    private var bindings: [String: String] {
        _ = shortcutRevision
        return UserDefaults.standard.dictionary(forKey: shortcutScope) as? [String: String] ?? [:]
    }

    func alternative(_ command: CommandKey) -> String {
        guard let value = bindings[command.rawValue], value.count == 1, "1234567890".contains(value) else { return "" }
        return value
    }

    func shortcut(_ command: CommandKey) -> KeyboardShortcut {
        let custom = alternative(command)
        let key = custom.isEmpty ? command.definition.key : custom
        return KeyboardShortcut(KeyEquivalent(Character(key)), modifiers: custom.isEmpty ? .command : [.control, .command])
    }

    func shortcutDisplay(_ command: CommandKey) -> String {
        let custom = alternative(command)
        if !custom.isEmpty { return "⌃⌘\(custom)" }
        let key = command.definition.key
        return "⌘\(key.count == 1 ? key.uppercased() : key)"
    }

    func changeShortcut(_ command: CommandKey, to key: String) -> String? {
        var values = bindings
        if !key.isEmpty, let other = CommandKey.allCases.first(where: { $0 != command && values[$0.rawValue] == key }) {
            return "⌃⌘\(key) already opens \(other.definition.title)."
        }
        values[command.rawValue] = key.isEmpty ? nil : key
        UserDefaults.standard.set(values, forKey: shortcutScope)
        shortcutRevision += 1
        return nil
    }
}

struct KeyboardSettings: View {
    let store: WorkbenchStore
    @State private var query = ""
    @State private var problem: String?

    private func matches(_ text: String) -> Bool {
        let needle = query.lowercased().replacingOccurrences(of: "cmd+", with: "⌘")
        return needle.isEmpty || text.localizedCaseInsensitiveContains(needle)
    }

    private var commands: [CommandKey] {
        CommandKey.allCases.filter { command in
            let (key, title) = command.definition
            let value = store.alternative(command)
            return matches("\(title) ⌘\(key) ⌃⌘\(value)")
        }
    }

    private static let coreShortcuts: [(title: String, shortcut: String)] = [
        ("Command palette", "⌘K"),
        ("New Lead conversation", "⇧⌘N"),
        ("Toggle diff inspector", "⌥⌘D"),
        ("Toggle side chat", "⌘L"),
        ("Toggle session info", "⌥⌘I"),
        ("Shared browser", "⇧⌘B"),
        ("Zen focus", "⌘\\"),
        ("Activity", "⌘."),
        ("Primary action", "⌘↵"),
        ("Stop generation", "⎋"),
        ("Settings", "⌘,"),
        ("Roadmap board or list", "V"),
        ("Roadmap comment", "⇧C"),
        ("Roadmap due date", "⇧D"),
    ]

    private static let paneShortcuts: [(title: String, shortcut: String)] = [
        ("Split right", "⌘D"),
        ("Split down", "⇧⌘D"),
        ("Zoom pane", "⌥⌘Z"),
        ("Close pane", "⇧⌘W"),
        ("Focus next pane", "⌥⌘]"),
        ("Focus previous pane", "⌥⌘["),
        ("Move pane forward", "⌃⌥⌘]"),
        ("Move pane backward", "⌃⌥⌘["),
    ]

    private static let terminalShortcuts: [(title: String, shortcut: String)] = [
        ("Toggle split terminal", "⌥⌘T"),
        ("Find", "⌘F"),
        ("Find next", "⌘G"),
        ("Find previous", "⇧⌘G"),
        ("Previous prompt", "⌘↑"),
        ("Next prompt", "⌘↓"),
        ("Increase font size", "⌘+"),
        ("Decrease font size", "⌘-"),
        ("Reset font size", "⌘0"),
        ("Clear screen", "⌃⌘K"),
    ]

    var body: some View {
        let core = Self.coreShortcuts.filter { matches("\($0.title) \($0.shortcut)") }
        let panes = Self.paneShortcuts.filter { matches("Terminal pane \($0.title) \($0.shortcut)") }
        let terminal = Self.terminalShortcuts.filter { matches("Terminal \($0.title) \($0.shortcut)") }
        let settings = matches("Terminal settings Option key Option as Meta Alt Left Right")
        let overlay = matches("Floating card and Lead overlay \(CardOverlayController.shared.settings.shortcut.displayLabel)")
        let menuBarLead = matches("Menu bar Lead companion shortcut \(LeadMenuBarController.shared.settings.shortcut.displayLabel)")
        let voice = matches("Voice dictation Right ⌥ Option")
        WorkspaceForm {
            Section {
                TextField("Search", text: $query, prompt: Text("Action or shortcut"))
                if let problem {
                    Label(problem, systemImage: "exclamationmark.circle")
                        .foregroundStyle(ToolrollPalette.danger)
                }
            }
            if commands.isEmpty && core.isEmpty && panes.isEmpty && terminal.isEmpty
                && !settings && !overlay && !menuBarLead && !voice {
                ContentUnavailableView.search(text: query)
            }
            if !commands.isEmpty {
                Section("Shortcuts") {
                    ForEach(commands, id: \.self) { command in
                        let (key, title) = command.definition
                        Picker(title, selection: Binding(get: { store.alternative(command) }, set: {
                            problem = store.changeShortcut(command, to: $0)
                        })) {
                            Text("⌘\(key.uppercased()) (Default)").tag("")
                            ForEach(Array("1234567890"), id: \.self) { digit in
                                Text("⌃⌘\(String(digit))").tag(String(digit))
                            }
                        }
                    }
                }
            }
            if !core.isEmpty {
                Section("Built-in") {
                    ForEach(core, id: \.title) { item in
                        LabeledContent(item.title, value: item.shortcut)
                    }
                }
            }
            if !panes.isEmpty {
                Section("Pane") {
                    ForEach(panes, id: \.title) { item in
                        LabeledContent(item.title, value: item.shortcut)
                    }
                }
            }
            if settings || !terminal.isEmpty {
                Section("Terminal") {
                    ForEach(terminal, id: \.title) { item in
                        LabeledContent(item.title, value: item.shortcut)
                    }
                    if settings {
                        Button("Terminal settings…") { store.showSettings(.terminal) }
                    }
                }
            }
            if overlay || menuBarLead || voice {
                Section("Global shortcuts") {
                    if menuBarLead { LeadMenuBarSettingsSection(controller: .shared) }
                    if overlay { CardOverlaySettingsSection(controller: .shared) }
                    if voice { VoiceDictationSettingsSection() }
                }
            }
        }
        .onChange(of: query) { problem = nil }
    }
}
