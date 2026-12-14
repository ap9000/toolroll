import AppKit
import CoreText
import GhosttyTerminal
import SwiftUI
import ToolrollSharedUI

enum GhosttyFontRegistrar {
    static let preferredFamily: String = {
        if hasFamily("SF Mono") { return "SF Mono" }
        let directory = "/System/Applications/Utilities/Terminal.app/Contents/Resources/Fonts"
        let faces = [
            "SF-Mono-Regular.otf",
            "SF-Mono-RegularItalic.otf",
            "SF-Mono-Medium.otf",
            "SF-Mono-MediumItalic.otf",
            "SF-Mono-Semibold.otf",
            "SF-Mono-SemiboldItalic.otf",
            "SF-Mono-Bold.otf",
            "SF-Mono-BoldItalic.otf",
        ]
        for face in faces {
            let path = "\(directory)/\(face)"
            guard FileManager.default.fileExists(atPath: path) else { continue }
            CTFontManagerRegisterFontsForURL(URL(fileURLWithPath: path) as CFURL, .process, nil)
        }
        return hasFamily("SF Mono") ? "SF Mono" : "Menlo"
    }()

    private static func hasFamily(_ name: String) -> Bool {
        let descriptor = CTFontDescriptorCreateWithAttributes([kCTFontFamilyNameAttribute: name] as CFDictionary)
        let matches = CTFontDescriptorCreateMatchingFontDescriptors(descriptor, nil) as? [CTFontDescriptor]
        return !(matches?.isEmpty ?? true)
    }
}

extension TerminalSurfaceTheme {
    @MainActor
    public static var currentSystemTheme: Self {
        let dark = NSApp?.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) != .aqua
        return dark ? .defaultDark : .defaultLight
    }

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

    static let ghosttyPaddingX = 10
    static let ghosttyPaddingY = 8

    var ghosttyConfig: String {
        ghosttyConfig(blinkCursor: true)
    }

    func ghosttyConfig(blinkCursor: Bool) -> String {
        func hex(_ rgb: TerminalSurfaceRGB) -> String {
            [rgb.r, rgb.g, rgb.b].map { value in
                String(format: "%02x", Int((min(1, max(0, value)) * 255).rounded()))
            }.joined()
        }
        let cursorColor = Self.accessibleCursorColor(cursor, on: background)
        var lines = [
            "font-family = \(GhosttyFontRegistrar.preferredFamily)",
            "font-size = \(min(24, max(10, fontSize)))",
            "adjust-cell-height = 10%",
            "foreground = \(hex(foreground))",
            "background = \(hex(background))",
            "background-opacity = 1",
            "cursor-color = \(hex(cursorColor))",
            "cursor-text = \(hex(background))",
            "cursor-style = block",
            "cursor-style-blink = \(blinkCursor ? "true" : "false")",
            "selection-background = \(hex(selection))",
            "selection-foreground = \(hex(foreground))",
            "minimum-contrast = 4.5",
            "window-padding-x = \(Self.ghosttyPaddingX)",
            "window-padding-y = \(Self.ghosttyPaddingY)",
            "window-padding-balance = true",
            "scrollback-limit = 33554432",
            "bell-features = no-audio",
            "clipboard-read = deny",
            "clipboard-write = deny",
            "copy-on-select = false",
            "keybind = clear",
        ]
        for (index, color) in ansiPalette.prefix(16).enumerated() {
            lines.append("palette = \(index)=#\(hex(color))")
        }
        return lines.joined(separator: "\n") + "\n"
    }

    private static func relativeLuminance(_ rgb: TerminalSurfaceRGB) -> Double {
        func linear(_ value: Double) -> Double {
            let clamped = min(1, max(0, value))
            return clamped <= 0.03928 ? clamped / 12.92 : pow((clamped + 0.055) / 1.055, 2.4)
        }
        return 0.2126 * linear(rgb.r) + 0.7152 * linear(rgb.g) + 0.0722 * linear(rgb.b)
    }

    private static func contrastRatio(_ first: TerminalSurfaceRGB, _ second: TerminalSurfaceRGB) -> Double {
        let l1 = relativeLuminance(first)
        let l2 = relativeLuminance(second)
        return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)
    }

    private static func accessibleCursorColor(
        _ cursor: TerminalSurfaceRGB,
        on background: TerminalSurfaceRGB
    ) -> TerminalSurfaceRGB {
        if contrastRatio(cursor, background) >= 4.6 { return cursor }
        let target: Double = relativeLuminance(background) > 0.5 ? 0 : 1
        var low = 0.0
        var high = 1.0
        for _ in 0..<12 {
            let mid = (low + high) * 0.5
            let candidate = TerminalSurfaceRGB(
                r: cursor.r + (target - cursor.r) * mid,
                g: cursor.g + (target - cursor.g) * mid,
                b: cursor.b + (target - cursor.b) * mid
            )
            if contrastRatio(candidate, background) >= 4.6 {
                high = mid
            } else {
                low = mid
            }
        }
        return TerminalSurfaceRGB(
            r: cursor.r + (target - cursor.r) * high,
            g: cursor.g + (target - cursor.g) * high,
            b: cursor.b + (target - cursor.b) * high
        )
    }
}
