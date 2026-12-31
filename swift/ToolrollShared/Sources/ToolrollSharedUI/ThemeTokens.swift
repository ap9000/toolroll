import SwiftUI
import ToolrollShared
#if canImport(AppKit)
import AppKit
#endif
#if canImport(UIKit)
import UIKit
#endif

public enum ToolrollColor {
    public static func dynamic(light: UInt32, dark: UInt32, lightAlpha: Double = 1, darkAlpha: Double = 1) -> Color {
        #if canImport(AppKit)
        return Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let hex = isDark ? dark : light
            let alpha = isDark ? darkAlpha : lightAlpha
            return NSColor(
                srgbRed: CGFloat((hex >> 16) & 0xff) / 255.0,
                green: CGFloat((hex >> 8) & 0xff) / 255.0,
                blue: CGFloat(hex & 0xff) / 255.0,
                alpha: alpha
            )
        })
        #elseif canImport(UIKit)
        return Color(uiColor: UIColor { traits in
            let isDark = traits.userInterfaceStyle == .dark
            let hex = isDark ? dark : light
            let alpha = isDark ? darkAlpha : lightAlpha
            return UIColor(
                red: CGFloat((hex >> 16) & 0xff) / 255.0,
                green: CGFloat((hex >> 8) & 0xff) / 255.0,
                blue: CGFloat(hex & 0xff) / 255.0,
                alpha: alpha
            )
        })
        #else
        return hex(light, alpha: lightAlpha)
        #endif
    }

    public static func dynamicRGB(_ light: ToolrollAccentRGB, _ dark: ToolrollAccentRGB) -> Color {
        #if canImport(AppKit)
        return Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let c = isDark ? dark : light
            return NSColor(srgbRed: c.r, green: c.g, blue: c.b, alpha: 1.0)
        })
        #elseif canImport(UIKit)
        return Color(uiColor: UIColor { traits in
            let c = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: c.r, green: c.g, blue: c.b, alpha: 1.0)
        })
        #else
        return Color(red: light.r, green: light.g, blue: light.b)
        #endif
    }

    public static func hex(_ value: UInt32, alpha: Double = 1) -> Color {
        Color(
            red: Double((value >> 16) & 0xff) / 255.0,
            green: Double((value >> 8) & 0xff) / 255.0,
            blue: Double(value & 0xff) / 255.0,
            opacity: alpha
        )
    }

    public static func relativeLuminance(r: Double, g: Double, b: Double) -> Double {
        func linear(_ c: Double) -> Double {
            c <= 0.04045 ? (c / 12.92) : pow((c + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
    }

    static func mix(_ a: Color, _ b: Color, _ fraction: Double, in env: EnvironmentValues) -> Color {
        let x = a.resolve(in: env), y = b.resolve(in: env)
        func channel(_ x: Float, _ y: Float) -> Double { Double(x) * (1 - fraction) + Double(y) * fraction }
        return Color(.sRGB, red: channel(x.red, y.red), green: channel(x.green, y.green), blue: channel(x.blue, y.blue))
    }

    public static func tint(for accentHex: String?, fallback: Color) -> Color {
        guard let tokens = ToolrollAccent.tokens(for: accentHex) else { return fallback }
        return dynamicRGB(tokens.light.tint, tokens.dark.tint)
    }

    public static func onTint(for accentHex: String?, fallback: Color) -> Color {
        guard let tokens = ToolrollAccent.tokens(for: accentHex) else { return fallback }
        return dynamicRGB(tokens.light.on, tokens.dark.on)
    }

    public static func tintSoft(for accentHex: String?, fallback: Color) -> Color {
        guard let tokens = ToolrollAccent.tokens(for: accentHex) else { return fallback }
        return dynamicRGB(tokens.light.soft, tokens.dark.soft)
    }
}

public extension Theme {
    func sentMessageFill(in env: EnvironmentValues) -> Color {
        guard self != .system else { return DesignTokens.messageSent }
        let palette = colors
        return ToolrollColor.mix(palette.surfaceCell, palette.tint, 0.18, in: env)
    }
}

public extension ThemeColors {
    /// The attach circle uses the window again inside the field.
    func composerFill(_ scheme: ColorScheme) -> Color {
        scheme == .light ? surfaceCell : surfaceField
    }
}

#if os(macOS)
public extension ThemeColors {
    /// Local workspace overrides leave the terminal, syntax and action palettes intact.
    func withSurfaces(
        window: Color,
        cell: Color,
        raised: Color,
        field: Color,
        content: Color? = nil,
        tint: Color? = nil,
        terminalBackground: Color? = nil,
        terminalForeground: Color? = nil
    ) -> Self {
        Self(tint: tint ?? self.tint, surfaceContent: content ?? surfaceContent,
             terminalBackground: terminalBackground ?? self.terminalBackground,
             terminalForeground: terminalForeground ?? self.terminalForeground,
             terminalCursor: tint ?? terminalCursor, terminalSelection: terminalSelection, terminalAnsi: terminalAnsi,
             syntaxKeyword: syntaxKeyword, syntaxString: syntaxString, syntaxNumber: syntaxNumber,
             syntaxComment: syntaxComment, syntaxFunction: syntaxFunction,
             surfaceWindow: window, surfaceCell: cell, surfaceRaised: raised, surfaceField: field, buttons: buttons)
    }
}

private struct WorkspaceField: ViewModifier {
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollThemedSurfaces) private var themed

    func body(content: Content) -> some View {
        if themed {
            content.textFieldStyle(.plain)
                .padding(.horizontal, 6).padding(.vertical, 4)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm))
        } else {
            content.textFieldStyle(.roundedBorder)
        }
    }
}

public extension View {
    func toolrollField() -> some View { modifier(WorkspaceField()) }
}

public extension EnvironmentValues {
    @Entry var toolrollThemedSurfaces = false
}
#endif

public extension EnvironmentValues {
    @Entry var toolrollSecondary: Color = DesignTokens.textSecondary
    @Entry var toolrollLineColor: Color = DesignTokens.separator
    @Entry var toolrollThemeColors: ThemeColors = Theme.system.colors
}

public func markdownText(_ string: String) -> Text {
    Text(CompanionText.inlineMarkdown(string))
}

public extension View {
    func discardingLinks() -> some View {
        environment(\.openURL, OpenURLAction { _ in .discarded })
    }
}
