import Foundation

public struct CardOverlayShortcut: Codable, Sendable, Equatable {
    public static let controlMask: UInt32 = 4096
    public static let optionMask: UInt32 = 2048
    public static let commandMask: UInt32 = 256
    public static let shiftMask: UInt32 = 512
    public static let allowedModifierMask: UInt32 = controlMask | optionMask | commandMask | shiftMask

    public static let defaultShortcut = CardOverlayShortcut(
        keyCode: 31,
        carbonModifiers: controlMask | shiftMask,
        keyLabel: "O"
    )

    public let keyCode: UInt32
    public let carbonModifiers: UInt32
    public let keyLabel: String

    public init(keyCode: UInt32, carbonModifiers: UInt32, keyLabel: String) {
        self.keyCode = keyCode
        self.carbonModifiers = carbonModifiers & Self.allowedModifierMask
        self.keyLabel = keyLabel.uppercased()
    }

    public var displayLabel: String {
        var parts = ""
        if (carbonModifiers & Self.controlMask) != 0 { parts += "⌃" }
        if (carbonModifiers & Self.optionMask) != 0 { parts += "⌥" }
        if (carbonModifiers & Self.shiftMask) != 0 { parts += "⇧" }
        if (carbonModifiers & Self.commandMask) != 0 { parts += "⌘" }
        return parts + keyLabel
    }

    public enum ValidationError: Sendable, Equatable {
        case missingModifier
        case forbiddenKey
        case reservedSystemShortcut

        public var message: String {
            switch self {
            case .missingModifier:
                return "Shortcut must include Control, Option, or Command."
            case .forbiddenKey:
                return "Escape, Tab, Return, Space, and Delete cannot be used as the overlay key."
            case .reservedSystemShortcut:
                return "That shortcut is reserved by macOS or standard app commands."
            }
        }
    }

    private static let forbiddenKeyCodes: Set<UInt32> = [36, 48, 49, 51, 53, 76, 117]

    private static let commandOnlyReservedKeyCodes: Set<UInt32> = [
        0, 6, 7, 8, 9, 12, 13, 4, 46, 43, 48, 49,
    ]

    public func validate() -> ValidationError? {
        let required = Self.controlMask | Self.optionMask | Self.commandMask
        if (carbonModifiers & required) == 0 {
            return .missingModifier
        }
        if Self.forbiddenKeyCodes.contains(keyCode) {
            return .forbiddenKey
        }
        if carbonModifiers == Self.commandMask && Self.commandOnlyReservedKeyCodes.contains(keyCode) {
            return .reservedSystemShortcut
        }
        if carbonModifiers == (Self.controlMask | Self.commandMask) && keyCode == 3 {
            return .reservedSystemShortcut
        }
        if carbonModifiers == (Self.commandMask | Self.shiftMask) && (keyCode == 20 || keyCode == 21 || keyCode == 23) {
            return .reservedSystemShortcut
        }
        return nil
    }

    public static func keyLabelForCode(_ keyCode: UInt32) -> String? {
        let map: [UInt32: String] = [
            0: "A", 1: "S", 2: "D", 3: "F", 4: "H", 5: "G", 6: "Z", 7: "X", 8: "C", 9: "V",
            11: "B", 12: "Q", 13: "W", 14: "E", 15: "R", 16: "Y", 17: "T",
            18: "1", 19: "2", 20: "3", 21: "4", 22: "6", 23: "5", 24: "=", 25: "9",
            26: "7", 27: "-", 28: "8", 29: "0", 30: "]", 31: "O", 32: "U", 33: "[",
            34: "I", 35: "P", 37: "L", 38: "J", 39: "'", 40: "K", 41: ";", 42: "\\",
            43: ",", 44: "/", 45: "N", 46: "M", 47: ".", 50: "`",
        ]
        return map[keyCode]
    }
}

public struct CardOverlaySettings: Codable, Sendable, Equatable {
    public var enabled: Bool
    public var shortcut: CardOverlayShortcut

    public static let `default` = CardOverlaySettings(
        enabled: true,
        shortcut: .defaultShortcut
    )

    public init(enabled: Bool = true, shortcut: CardOverlayShortcut = .defaultShortcut) {
        self.enabled = enabled
        self.shortcut = shortcut
    }
}

public enum CardOverlaySettingsStore {
    public static func defaultURL() -> URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home
            .appendingPathComponent(".config", isDirectory: true)
            .appendingPathComponent("toolroll", isDirectory: true)
            .appendingPathComponent("card-overlay.json")
    }

    public static func load(from url: URL = defaultURL()) -> CardOverlaySettings {
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(CardOverlaySettings.self, from: data)
        else {
            return .default
        }
        if decoded.shortcut.validate() != nil {
            return CardOverlaySettings(enabled: decoded.enabled, shortcut: .defaultShortcut)
        }
        return decoded
    }

    public static func save(_ settings: CardOverlaySettings, to url: URL = defaultURL()) {
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(settings) else { return }
        try? data.write(to: url, options: .atomic)
    }
}

public struct CardOverlayItem: Identifiable, Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        case agentRequest(AgentRequest)
        case waitingTask(WorkRow)
        case finishedTask(WorkRow)
    }

    public let id: String
    public let kind: Kind

    public init(id: String, kind: Kind) {
        self.id = id
        self.kind = kind
    }

    public var isDecision: Bool {
        switch kind {
        case .agentRequest, .waitingTask: return true
        case .finishedTask: return false
        }
    }

    public var project: String? {
        switch kind {
        case .agentRequest(let req): return req.projectName
        case .waitingTask(let row), .finishedTask(let row): return row.project
        }
    }

    public var taskId: String? {
        switch kind {
        case .agentRequest: return nil
        case .waitingTask(let row), .finishedTask(let row): return row.id
        }
    }

    public var title: String {
        switch kind {
        case .agentRequest(let req): return req.summary
        case .waitingTask(let row), .finishedTask(let row): return row.title
        }
    }
}

public enum CardOverlayTargetPicker {
    public static func buildStack(
        agentRequests: [AgentRequest],
        rows: [WorkRow],
        lastNotifiedTaskId: String?,
        deferredIds: [String] = [],
        projectFilter: String? = nil
    ) -> [CardOverlayItem] {
        var items: [CardOverlayItem] = []

        if let notified = lastNotifiedTaskId,
           let notifiedWaiting = rows.first(where: { $0.id == notified && $0.status == .needs }) {
            items.append(CardOverlayItem(id: "task:\(notifiedWaiting.id)", kind: .waitingTask(notifiedWaiting)))
        }

        for req in agentRequests {
            items.append(CardOverlayItem(id: "req:\(req.id)", kind: .agentRequest(req)))
        }

        for row in rows where row.status == .needs {
            let itemId = "task:\(row.id)"
            if !items.contains(where: { $0.id == itemId }) {
                items.append(CardOverlayItem(id: itemId, kind: .waitingTask(row)))
            }
        }

        if let notified = lastNotifiedTaskId,
           let notifiedDone = rows.first(where: { $0.id == notified && $0.status == .finished }) {
            items.append(CardOverlayItem(id: "task:\(notifiedDone.id)", kind: .finishedTask(notifiedDone)))
        }

        if let projectFilter, !projectFilter.isEmpty {
            items = items.filter { $0.project == projectFilter }
        }

        guard !deferredIds.isEmpty else { return items }
        let deferredSet = Set(deferredIds)
        let active = items.filter { !deferredSet.contains($0.id) }
        var tail: [CardOverlayItem] = []
        for id in deferredIds {
            if let match = items.first(where: { $0.id == id }) {
                tail.append(match)
            }
        }
        return active + tail
    }

    public static func resolvedIndex(
        currentId: String?,
        in stack: [CardOverlayItem]
    ) -> Int {
        guard !stack.isEmpty else { return 0 }
        if let currentId, let idx = stack.firstIndex(where: { $0.id == currentId }) {
            return idx
        }
        return 0
    }
}

public enum CardOverlayContextComposer {
    public static func targetProject(
        explicitProject: String?,
        activeCard: CardOverlayItem?,
        attachCardContext: Bool
    ) -> String? {
        if let explicitProject, !explicitProject.isEmpty {
            return explicitProject
        }
        if attachCardContext, let cardProject = activeCard?.project, !cardProject.isEmpty {
            return cardProject
        }
        return nil
    }

    public static func messageBody(
        text: String,
        activeCard: CardOverlayItem?,
        attachCardContext: Bool
    ) -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard attachCardContext, let card = activeCard, !trimmed.isEmpty else {
            return trimmed
        }
        if let taskId = card.taskId {
            if trimmed.contains(taskId) { return trimmed }
            return "[Regarding \(taskId): \(card.title)]\n\(trimmed)"
        }
        return "[Regarding request: \(card.title)]\n\(trimmed)"
    }
}

public struct CardOverlayRect: Sendable, Equatable {
    public let x: Double
    public let y: Double
    public let width: Double
    public let height: Double

    public init(x: Double, y: Double, width: Double, height: Double) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

public enum CardOverlayGeometry {
    public static func panelFrame(visibleFrame: CardOverlayRect) -> CardOverlayRect {
        let edgeInset: Double = 20
        let verticalMargin: Double = 24
        let idealWidth = min(max(460, visibleFrame.width * 0.34), 560)
        let width = min(idealWidth, max(340, visibleFrame.width - edgeInset * 2))
        let height = max(360, visibleFrame.height - verticalMargin * 2)
        let x = visibleFrame.x + visibleFrame.width - width - edgeInset
        let y = visibleFrame.y + (visibleFrame.height - height) / 2.0
        return CardOverlayRect(x: x, y: y, width: width, height: height)
    }
}
