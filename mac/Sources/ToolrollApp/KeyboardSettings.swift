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
    @AppStorage(TerminalOptionAsMeta.preferenceKey) private var optionAsMeta = TerminalOptionAsMeta.preferred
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

    private static let paneShortcuts: [(title: String, shortcut: String)] = [
        ("Split Right", "⌘D"),
        ("Split Down", "⇧⌘D"),
        ("Zoom Pane", "⌥⌘Z"),
        ("Close Pane", "⇧⌘W"),
        ("Focus Next Pane", "⌥⌘]"),
        ("Focus Previous Pane", "⌥⌘["),
        ("Move Pane Forward", "⌃⌥⌘]"),
        ("Move Pane Backward", "⌃⌥⌘["),
    ]

    private var matchingPaneShortcuts: [(title: String, shortcut: String)] {
        Self.paneShortcuts.filter { matches("\($0.title) \($0.shortcut)") }
    }

    var body: some View {
        let terminal = matches("Terminal Option as Meta Alt Left Right")
        let overlay = matches("Floating card and Lead overlay \(CardOverlayController.shared.settings.shortcut.displayLabel)")
        let voice = matches("Voice dictation Right ⌥ Option")
        Form {
            TextField("Search", text: $query, prompt: Text("Action or shortcut"))
            if let problem {
                Label(problem, systemImage: "exclamationmark.circle").foregroundStyle(.secondary)
            }
            if commands.isEmpty && matchingPaneShortcuts.isEmpty && !terminal && !overlay && !voice {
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
            if !matchingPaneShortcuts.isEmpty {
                Section("Pane") {
                    ForEach(matchingPaneShortcuts, id: \.title) { item in
                        LabeledContent(item.title, value: item.shortcut)
                    }
                }
            }
            if terminal {
                Section("Terminal") {
                    Picker("Option as Meta", selection: $optionAsMeta) {
                        Text("Left Option").tag(TerminalOptionAsMeta.left)
                        Text("Right Option").tag(TerminalOptionAsMeta.right)
                        Text("Both Option keys").tag(TerminalOptionAsMeta.both)
                        Text("Off").tag(TerminalOptionAsMeta.off)
                    }
                }
            }
            if overlay || voice {
                Section("Global shortcuts") {
                    if overlay { CardOverlaySettingsSection(controller: .shared) }
                    if voice { VoiceDictationSettingsSection() }
                }
            }
        }
        .formStyle(.grouped)
        .onChange(of: query) { problem = nil }
    }
}
