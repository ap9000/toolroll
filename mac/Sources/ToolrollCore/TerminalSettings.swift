import AppKit
import GhosttyTheme
import Observation

public struct TerminalSettings: Codable, Equatable, Sendable {
    public enum Cursor: String, Codable, CaseIterable, Sendable { case block, bar, underline }
    public enum Bell: String, Codable, CaseIterable, Sendable { case off, visual, visualAndSound }

    public var fontFamily = "SF Mono"
    public var fontSize = 12.0
    public var ligatures = true
    public var lineHeightPercent = 10
    public var cursor: Cursor = .block
    public var blink = true
    public var paddingX = 12
    public var paddingY = 8
    public var scrollbackBytes = 32 << 20
    public var copyOnSelect = false
    public var bell: Bell = .visual
    public var optionAsMeta: TerminalOptionAsMeta = .left
    public var useGhosttyTheme = false
    public var lightTheme = ""
    public var darkTheme = ""

    public init() {}

    private static let key = "terminalSettings"
    static let changed = Notification.Name("ToolrollTerminalSettingsChanged")

    @MainActor public static func load(from defaults: UserDefaults = .standard) -> Self {
        var value = defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(Self.self, from: $0) } ?? Self()
        value.optionAsMeta = TerminalOptionAsMeta(rawValue: defaults.string(forKey: TerminalOptionAsMeta.preferenceKey) ?? "") ?? .left
        return value.validated()
    }

    @MainActor public func save(to defaults: UserDefaults = .standard) throws {
        let value = validated()
        defaults.set(try JSONEncoder().encode(value), forKey: Self.key)
        defaults.set(value.optionAsMeta.rawValue, forKey: TerminalOptionAsMeta.preferenceKey)
        NotificationCenter.default.post(name: Self.changed, object: defaults)
    }

    @MainActor static func installedFamily(_ family: String) -> Bool {
        guard !family.isEmpty, family.utf8.count <= 128,
              family.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) || " .-_".unicodeScalars.contains($0) })
        else { return false }
        if family == GhosttyFontRegistrar.preferredFamily { return true }
        guard let font = NSFontManager.shared.font(withFamily: family, traits: [], weight: 5, size: 12) else { return false }
        return font.isFixedPitch && font.familyName == family
    }

    @MainActor public func validated() -> Self {
        var s = self
        if !Self.installedFamily(fontFamily) { s.fontFamily = GhosttyFontRegistrar.preferredFamily }
        s.fontSize = fontSize.isFinite ? min(24, max(10, fontSize)) : 12
        s.lineHeightPercent = min(50, max(0, lineHeightPercent))
        s.paddingX = min(32, max(0, paddingX))
        s.paddingY = min(32, max(0, paddingY))
        s.scrollbackBytes = min(32 << 20, max(1 << 20, scrollbackBytes))
        return s
    }

    public static func themeNames(dark: Bool) -> [String] {
        GhosttyThemeCatalog.allThemes.filter { $0.isDark == dark }.map(\.name)
    }

    public func resolvedTheme(_ base: TerminalSurfaceTheme) -> TerminalSurfaceTheme {
        guard useGhosttyTheme,
              let theme = GhosttyThemeCatalog.theme(named: base.isDark ? darkTheme : lightTheme) else { return base }
        func rgb(_ value: String?) -> TerminalSurfaceRGB? {
            guard let value, value.count == 6, let color = UInt32(value, radix: 16) else { return nil }
            return TerminalSurfaceRGB(hex: color)
        }
        guard let background = rgb(theme.background), let foreground = rgb(theme.foreground) else { return base }
        return TerminalSurfaceTheme(
            foreground: foreground, background: background, cursor: rgb(theme.cursorColor) ?? foreground,
            selection: rgb(theme.selectionBackground) ?? base.selection,
            ansiPalette: (0..<16).map { rgb(theme.palette[$0]) ?? foreground },
            fontSize: base.fontSize, dark: base.isDark, glass: base.glass, selectionText: rgb(theme.selectionForeground)
        )
    }
}

@MainActor @Observable
public final class TerminalSurfaceStatus {
    public internal(set) var directoryLabel: String?
    public internal(set) var lastExitCode: Int?
    public internal(set) var hoverURL: String?
    public internal(set) var bellCount = 0

    func clear() {
        directoryLabel = nil
        lastExitCode = nil
        hoverURL = nil
        bellCount = 0
    }
}
