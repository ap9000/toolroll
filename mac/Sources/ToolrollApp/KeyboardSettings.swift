import SwiftUI
import ToolrollCore

/// A separate set for each account and server. Only offer combinations outside
/// the app's other menus, text input and the system's single-modifier commands.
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
    @State private var query = ""
    @State private var problem: String?

    private var matches: [CommandKey] {
        let needle = query.lowercased().replacingOccurrences(of: "cmd+", with: "⌘")
        return CommandKey.allCases.filter { command in
            let (key, title) = command.definition
            let value = store.alternative(command)
            return needle.isEmpty || "\(title) ⌘\(key) ⌃⌘\(value)".localizedCaseInsensitiveContains(needle)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Keyboard Shortcuts").font(.title2.bold())
                Spacer()
                Button("Done") { store.isKeyboardSettingsOpen = false }.keyboardShortcut(.cancelAction)
            }
            TextField("Action or shortcut", text: $query)
            if let problem { Text(problem).foregroundStyle(.secondary) }
            if matches.isEmpty {
                ContentUnavailableView.search(text: query)
            } else {
                Form {
                    ForEach(matches, id: \.self) { command in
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
                .formStyle(.grouped)
            }
        }
        .padding(20)
        .frame(width: 480, height: 500)
    }
}
