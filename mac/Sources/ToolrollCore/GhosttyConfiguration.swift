import AppKit
import GhosttyTerminal
import SwiftUI
import ToolrollSharedUI

extension TerminalSurfaceTheme {
    static func resolvedSystemTheme(dark: Bool) -> Self {
        var environment = EnvironmentValues()
        environment.colorScheme = dark ? .dark : .light
        func rgb(_ color: Color) -> TerminalSurfaceRGB {
            let value = color.resolve(in: environment)
            return TerminalSurfaceRGB(r: Double(value.red), g: Double(value.green), b: Double(value.blue))
        }
        return Self(
            foreground: rgb(DesignTokens.terminalForeground),
            background: rgb(DesignTokens.terminalBackground),
            cursor: rgb(DesignTokens.terminalCursor),
            selection: rgb(DesignTokens.terminalSelection),
            ansiPalette: DesignTokens.terminalAnsi.map(rgb),
            fontSize: 12
        )
    }

    static let ghosttyPadding = 4

    var ghosttyConfig: String {
        func hex(_ rgb: TerminalSurfaceRGB) -> String {
            [rgb.r, rgb.g, rgb.b].map { value in
                String(format: "%02x", Int((min(1, max(0, value)) * 255).rounded()))
            }.joined()
        }
        var lines = [
            "font-family = SF Mono",
            "font-size = \(min(24, max(10, fontSize)))",
            "foreground = \(hex(foreground))",
            "background = \(hex(background))",
            "background-opacity = 1",
            "cursor-color = \(hex(cursor))",
            "cursor-style = block",
            "cursor-style-blink = false",
            "selection-background = \(hex(selection))",
            "selection-foreground = \(hex(foreground))",
            "minimum-contrast = 4.5",
            "window-padding-x = \(Self.ghosttyPadding)",
            "window-padding-y = \(Self.ghosttyPadding)",
            "scrollback-limit = 33554432",
            "bell-features = no-audio",
            "clipboard-read = deny",
            "clipboard-write = deny",
            "copy-on-select = false",
            "keybind = clear"
        ]
        for (index, color) in ansiPalette.prefix(16).enumerated() {
            lines.append("palette = \(index)=#\(hex(color))")
        }
        return lines.joined(separator: "\n") + "\n"
    }
}
