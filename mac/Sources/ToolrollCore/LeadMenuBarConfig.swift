import CoreGraphics
import Foundation

public struct LeadMenuBarSettings: Codable, Sendable, Equatable {
    public static let defaultShortcut = CardOverlayShortcut(
        keyCode: 47,
        carbonModifiers: CardOverlayShortcut.optionMask,
        keyLabel: "."
    )

    public var enabled: Bool
    public var shortcut: CardOverlayShortcut
    public var shortcutTipDismissed: Bool

    public static let `default` = LeadMenuBarSettings(
        enabled: true,
        shortcut: defaultShortcut,
        shortcutTipDismissed: false
    )

    public init(
        enabled: Bool = true,
        shortcut: CardOverlayShortcut = LeadMenuBarSettings.defaultShortcut,
        shortcutTipDismissed: Bool = false
    ) {
        self.enabled = enabled
        self.shortcut = shortcut
        self.shortcutTipDismissed = shortcutTipDismissed
    }

    public var keycapParts: [String] {
        var parts: [String] = []
        if (shortcut.carbonModifiers & CardOverlayShortcut.controlMask) != 0 { parts.append("⌃") }
        if (shortcut.carbonModifiers & CardOverlayShortcut.optionMask) != 0 { parts.append("⌥") }
        if (shortcut.carbonModifiers & CardOverlayShortcut.shiftMask) != 0 { parts.append("⇧") }
        if (shortcut.carbonModifiers & CardOverlayShortcut.commandMask) != 0 { parts.append("⌘") }
        parts.append(shortcut.keyLabel)
        return parts
    }
}

public enum LeadMenuBarSettingsStore {
    public static func defaultURL() -> URL {
        let home = FileManager.default.homeDirectoryForCurrentUser
        return home
            .appendingPathComponent(".config", isDirectory: true)
            .appendingPathComponent("toolroll", isDirectory: true)
            .appendingPathComponent("lead-menu-bar.json")
    }

    public static func load(from url: URL = defaultURL()) -> LeadMenuBarSettings {
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(LeadMenuBarSettings.self, from: data)
        else {
            return .default
        }
        if decoded.shortcut.validate() != nil {
            return LeadMenuBarSettings(
                enabled: decoded.enabled,
                shortcut: LeadMenuBarSettings.defaultShortcut,
                shortcutTipDismissed: decoded.shortcutTipDismissed
            )
        }
        return decoded
    }

    public static func save(_ settings: LeadMenuBarSettings, to url: URL = defaultURL()) {
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(settings) else { return }
        try? data.write(to: url, options: .atomic)
    }
}

public enum LeadMenuBarLayout {
    public static let panelWidth: CGFloat = 416
    public static let topGap: CGFloat = 8
    public static let edgePadding: CGFloat = 12
    public static let minCompactHeight: CGFloat = 152
    public static let maxExpandedHeight: CGFloat = 540

    public static func anchoredFrame(
        panelSize: CGSize,
        anchorRect: CGRect?,
        visibleFrame: CGRect,
        edgePadding: CGFloat = edgePadding,
        topGap: CGFloat = topGap
    ) -> CGRect {
        let maxW = max(240, visibleFrame.width - edgePadding * 2)
        let maxH = max(minCompactHeight, visibleFrame.height - edgePadding * 2 - topGap)
        let width = min(panelSize.width, maxW)
        let height = min(panelSize.height, maxH)

        let idealX: CGFloat
        if let anchorRect, anchorRect.width > 0 {
            idealX = anchorRect.midX - width / 2
        } else {
            idealX = visibleFrame.maxX - width - edgePadding
        }
        let minX = visibleFrame.minX + edgePadding
        let maxX = max(minX, visibleFrame.maxX - width - edgePadding)
        let x = min(max(idealX, minX), maxX)

        let anchorTop = anchorRect.map { min($0.minY, visibleFrame.maxY) } ?? visibleFrame.maxY
        let topY = anchorTop - topGap
        let minY = visibleFrame.minY + edgePadding
        let y = max(minY, topY - height)

        return CGRect(x: x.rounded(), y: y.rounded(), width: width.rounded(), height: height.rounded())
    }
}
