import Foundation

public enum RoadmapShortcutAction: String, Sendable, CaseIterable, Equatable {
    case moveDown = "move-down"
    case moveUp = "move-up"
    case open = "open"
    case peek = "peek"
    case escape = "escape"
    case toggleLayout = "toggle-layout"
    case toggleInspector = "toggle-inspector"
    case search = "search"
    case goInbox = "go-inbox"
    case goMine = "go-mine"
    case goNext = "go-next"
    case goDone = "go-done"
    case goProject = "go-project"
    case goViews = "go-views"
    case select = "select"
    case create = "create"
    case status = "status"
    case priority = "priority"
    case labelAdd = "label-add"
    case labelRemove = "label-remove"
    case assign = "assign"
    case assignMe = "assign-me"
    case edit = "edit"
    case rename = "rename"
    case due = "due"
    case project = "project"
    case comment = "comment"
    case submit = "submit"
    case copyId = "copy-id"
    case copyUrl = "copy-url"
    case depRelates = "dep-relates"
    case depBlocks = "dep-blocks"
    case depBlockedBy = "dep-blocked-by"
    case promote = "promote"
    case filter = "filter"
    case filterClearLast = "filter-clear-last"
    case filterClearAll = "filter-clear-all"
}

public enum RoadmapKeyResolution: Sendable, Equatable {
    case action(RoadmapShortcutAction)
    case commandMenu
    case help
    case pendingChord(String)
    case unhandled
}

public struct RoadmapShortcutBinding: Sendable, Equatable, Identifiable {
    public var id: String { keys }
    public let keys: String
    public let displayKeys: String
    public let says: String
    public let resolution: RoadmapKeyResolution

    public init(keys: String, displayKeys: String, says: String, resolution: RoadmapKeyResolution) {
        self.keys = keys
        self.displayKeys = displayKeys
        self.says = says
        self.resolution = resolution
    }
}

public struct RoadmapKeyInput: Sendable, Equatable {
    public let key: String
    public let command: Bool
    public let shift: Bool
    public let option: Bool
    public let control: Bool

    public init(
        key: String,
        command: Bool = false,
        shift: Bool = false,
        option: Bool = false,
        control: Bool = false
    ) {
        self.key = key
        self.command = command
        self.shift = shift
        self.option = option
        self.control = control
    }
}

public enum RoadmapKeymap {
    public static let chordWindowSeconds: TimeInterval = 0.8

    public static let allBindings: [RoadmapShortcutBinding] = [
        RoadmapShortcutBinding(keys: "j", displayKeys: "j", says: "next item", resolution: .action(.moveDown)),
        RoadmapShortcutBinding(keys: "k", displayKeys: "k", says: "previous item", resolution: .action(.moveUp)),
        RoadmapShortcutBinding(keys: "Enter", displayKeys: "⏎", says: "open selected item", resolution: .action(.open)),
        RoadmapShortcutBinding(keys: "Space", displayKeys: "Space", says: "peek selected item", resolution: .action(.peek)),
        RoadmapShortcutBinding(keys: "Escape", displayKeys: "Esc", says: "close sheet or clear selection", resolution: .action(.escape)),
        RoadmapShortcutBinding(keys: "Cmd+B", displayKeys: "⌘B", says: "switch List and Board", resolution: .action(.toggleLayout)),
        RoadmapShortcutBinding(keys: "Cmd+I", displayKeys: "⌘I", says: "toggle properties sidebar", resolution: .action(.toggleInspector)),
        RoadmapShortcutBinding(keys: "Cmd+K", displayKeys: "⌘K", says: "command menu", resolution: .commandMenu),
        RoadmapShortcutBinding(keys: "/", displayKeys: "/", says: "search roadmap", resolution: .action(.search)),
        RoadmapShortcutBinding(keys: "g i", displayKeys: "g i", says: "go to Inbox", resolution: .action(.goInbox)),
        RoadmapShortcutBinding(keys: "g m", displayKeys: "g m", says: "go to My items", resolution: .action(.goMine)),
        RoadmapShortcutBinding(keys: "g b", displayKeys: "g b", says: "go to Next up", resolution: .action(.goNext)),
        RoadmapShortcutBinding(keys: "g d", displayKeys: "g d", says: "go to Done", resolution: .action(.goDone)),
        RoadmapShortcutBinding(keys: "g p", displayKeys: "g p", says: "filter by project", resolution: .action(.goProject)),
        RoadmapShortcutBinding(keys: "g s", displayKeys: "g s", says: "saved views", resolution: .action(.goViews)),
        RoadmapShortcutBinding(keys: "?", displayKeys: "?", says: "these shortcuts", resolution: .help),
        RoadmapShortcutBinding(keys: "x", displayKeys: "x", says: "select item for bulk actions", resolution: .action(.select)),
        RoadmapShortcutBinding(keys: "c", displayKeys: "c", says: "new roadmap item", resolution: .action(.create)),
        RoadmapShortcutBinding(keys: "s", displayKeys: "s", says: "change status (column)", resolution: .action(.status)),
        RoadmapShortcutBinding(keys: "p", displayKeys: "p", says: "change priority", resolution: .action(.priority)),
        RoadmapShortcutBinding(keys: "l", displayKeys: "l", says: "add label", resolution: .action(.labelAdd)),
        RoadmapShortcutBinding(keys: "Shift+L", displayKeys: "⇧L", says: "remove label", resolution: .action(.labelRemove)),
        RoadmapShortcutBinding(keys: "a", displayKeys: "a", says: "assign", resolution: .action(.assign)),
        RoadmapShortcutBinding(keys: "i", displayKeys: "i", says: "assign to me", resolution: .action(.assignMe)),
        RoadmapShortcutBinding(keys: "e", displayKeys: "e", says: "edit item", resolution: .action(.edit)),
        RoadmapShortcutBinding(keys: "r", displayKeys: "r", says: "rename title", resolution: .action(.rename)),
        RoadmapShortcutBinding(keys: "Cmd+D", displayKeys: "⌘D", says: "set due date", resolution: .action(.due)),
        RoadmapShortcutBinding(keys: "Shift+P", displayKeys: "⇧P", says: "set project", resolution: .action(.project)),
        RoadmapShortcutBinding(keys: "Cmd+M", displayKeys: "⌘M", says: "add comment", resolution: .action(.comment)),
        RoadmapShortcutBinding(keys: "Cmd+Enter", displayKeys: "⌘⏎", says: "submit form or comment", resolution: .action(.submit)),
        RoadmapShortcutBinding(keys: "Shift+Cmd+.", displayKeys: "⇧⌘.", says: "copy item ID", resolution: .action(.copyId)),
        RoadmapShortcutBinding(keys: "Shift+Cmd+,", displayKeys: "⇧⌘,", says: "copy item link", resolution: .action(.copyUrl)),
        RoadmapShortcutBinding(keys: "m r", displayKeys: "m r", says: "relate to item", resolution: .action(.depRelates)),
        RoadmapShortcutBinding(keys: "m x", displayKeys: "m x", says: "mark blocking", resolution: .action(.depBlocks)),
        RoadmapShortcutBinding(keys: "m b", displayKeys: "m b", says: "mark blocked by", resolution: .action(.depBlockedBy)),
        RoadmapShortcutBinding(keys: "t", displayKeys: "t", says: "Turn into task", resolution: .action(.promote)),
        RoadmapShortcutBinding(keys: "f", displayKeys: "f", says: "filter items", resolution: .action(.filter)),
        RoadmapShortcutBinding(keys: "Shift+F", displayKeys: "⇧F", says: "clear last filter", resolution: .action(.filterClearLast)),
        RoadmapShortcutBinding(keys: "Opt+Shift+F", displayKeys: "⌥⇧F", says: "clear all filters", resolution: .action(.filterClearAll)),
    ]

    public static func canonicalKey(_ input: RoadmapKeyInput) -> String? {
        let lower = input.key.lowercased()
        if input.command && !input.option && !input.control {
            if input.shift {
                if input.key == "." || input.key == ">" { return "Shift+Cmd+." }
                if input.key == "," || input.key == "<" { return "Shift+Cmd+," }
                return nil
            }
            switch lower {
            case "b": return "Cmd+B"
            case "i": return "Cmd+I"
            case "k": return "Cmd+K"
            case "d": return "Cmd+D"
            case "m": return "Cmd+M"
            case "enter", "return", "\r", "\n": return "Cmd+Enter"
            default: return nil
            }
        }
        if !input.command && !input.control && input.option && input.shift {
            if lower == "f" || input.key == "Ï" { return "Opt+Shift+F" }
            return nil
        }
        if input.command || input.control || input.option {
            return nil
        }
        switch input.key {
        case " ": return "Space"
        case "\r", "\n", "Enter", "Return": return "Enter"
        case "\u{1B}", "Escape": return "Escape"
        case "ArrowDown": return "j"
        case "ArrowUp": return "k"
        default: break
        }
        if input.shift {
            if lower == "l" { return "Shift+L" }
            if lower == "p" { return "Shift+P" }
            if lower == "f" { return "Shift+F" }
            if input.key == "?" { return "?" }
        }
        return input.key
    }

    private static let singleMap: [String: RoadmapKeyResolution] = {
        var map: [String: RoadmapKeyResolution] = [:]
        for binding in allBindings where !binding.keys.contains(" ") {
            map[binding.keys] = binding.resolution
        }
        return map
    }()

    private static let chordMap: [String: [String: RoadmapKeyResolution]] = {
        var map: [String: [String: RoadmapKeyResolution]] = [:]
        for binding in allBindings {
            let parts = binding.keys.split(separator: " ").map(String.init)
            guard parts.count == 2 else { continue }
            map[parts[0], default: [:]][parts[1]] = binding.resolution
        }
        return map
    }()

    public struct State: Sendable, Equatable {
        public private(set) var pendingChord: String?
        private var pendingAt: Date?

        public init() {}

        public mutating func clearPending() {
            pendingChord = nil
            pendingAt = nil
        }

        public mutating func resolve(_ input: RoadmapKeyInput, now: Date = Date()) -> RoadmapKeyResolution {
            if let at = pendingAt, now.timeIntervalSince(at) > RoadmapKeymap.chordWindowSeconds {
                clearPending()
            }
            guard let key = RoadmapKeymap.canonicalKey(input) else {
                clearPending()
                return .unhandled
            }
            if key == "Escape" {
                clearPending()
                return .action(.escape)
            }
            if let prefix = pendingChord {
                clearPending()
                if let hit = RoadmapKeymap.chordMap[prefix]?[key.lowercased()] {
                    return hit
                }
                return .unhandled
            }
            if RoadmapKeymap.chordMap[key] != nil {
                pendingChord = key
                pendingAt = now
                return .pendingChord(key)
            }
            return RoadmapKeymap.singleMap[key] ?? .unhandled
        }
    }
}

@MainActor
public final class RoadmapUndoCoordinator: ObservableObject {
    public let undoManager: UndoManager
    @Published public private(set) var statusLine: String?
    @Published public private(set) var canUndo: Bool = false
    @Published public private(set) var canRedo: Bool = false
    private var generation: UInt64 = 0
    private var inFlightTasks: [UUID: Task<Void, Never>] = [:]

    public init(undoManager: UndoManager = UndoManager()) {
        self.undoManager = undoManager
        self.undoManager.levelsOfUndo = 40
    }

    public func setStatus(_ text: String?) {
        statusLine = text
    }

    public func register(
        actionName: String,
        status: String,
        undo undoWork: @escaping @MainActor () async -> Bool,
        redo redoWork: @escaping @MainActor () async -> Bool
    ) {
        statusLine = "\(status) · ⌘Z to undo"
        registerInternal(actionName: actionName, generation: generation, undo: undoWork, redo: redoWork)
        refreshCapabilities()
    }

    private func registerInternal(
        actionName: String,
        generation expectedGen: UInt64,
        undo undoWork: @escaping @MainActor () async -> Bool,
        redo redoWork: @escaping @MainActor () async -> Bool
    ) {
        undoManager.registerUndo(withTarget: self) { target in
            MainActor.assumeIsolated {
                guard target.generation == expectedGen else { return }
                target.registerInternal(actionName: actionName, generation: expectedGen, undo: redoWork, redo: undoWork)
                target.refreshCapabilities()
                let taskId = UUID()
                let task = Task { @MainActor in
                    defer { target.inFlightTasks.removeValue(forKey: taskId) }
                    guard target.generation == expectedGen, !Task.isCancelled else { return }
                    let ok = await undoWork()
                    guard target.generation == expectedGen, !Task.isCancelled else { return }
                    if ok {
                        target.statusLine = "Undid \(actionName.lowercased())."
                    }
                    target.refreshCapabilities()
                }
                target.inFlightTasks[taskId] = task
            }
        }
        undoManager.setActionName(actionName)
    }

    @discardableResult
    public func undo() -> Bool {
        guard undoManager.canUndo else { return false }
        undoManager.undo()
        refreshCapabilities()
        return true
    }

    @discardableResult
    public func redo() -> Bool {
        guard undoManager.canRedo else { return false }
        undoManager.redo()
        refreshCapabilities()
        return true
    }

    public func clear() {
        generation &+= 1
        for task in inFlightTasks.values {
            task.cancel()
        }
        inFlightTasks.removeAll()
        undoManager.removeAllActions()
        statusLine = nil
        refreshCapabilities()
    }

    private func refreshCapabilities() {
        canUndo = undoManager.canUndo
        canRedo = undoManager.canRedo
    }
}
