// Generated from src/keymap-global.ts by node scripts/shortcut-keys.mjs.
enum CommandKey: String, CaseIterable {
    case newTask, home, library, chat, agents, settings, sidebar, inspector, terminal, drawer, back, forward, help

    var definition: (key: String, title: String) {
        switch self {
        case .newTask: ("n", "new task")
        case .home: ("1", "go Home")
        case .library: ("2", "Library")
        case .chat: ("3", "Chat")
        case .agents: ("4", "Agents")
        case .settings: ("5", "Settings")
        case .sidebar: ("b", "Toggle sidebar")
        case .inspector: ("i", "Toggle inspector")
        case .terminal: ("t", "Open terminal")
        case .drawer: ("j", "Terminal drawer")
        case .back: ("[", "Back")
        case .forward: ("]", "Forward")
        case .help: ("/", "Keyboard shortcuts")
        }
    }
}
