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
            fontSize: 12, dark: dark
        )
    }

    @MainActor
    func ghosttyConfig(blinkCursor: Bool, settings: TerminalSettings = TerminalSettings()) -> String {
        let options = settings.validated()
        return options.resolvedTheme(self).renderConfig(options, blink: blinkCursor && options.blink)
    }

    private func renderConfig(_ options: TerminalSettings, blink: Bool) -> String {
        func hex(_ rgb: TerminalSurfaceRGB) -> String {
            [rgb.r, rgb.g, rgb.b].map { value in
                String(format: "%02x", Int((min(1, max(0, value)) * 255).rounded()))
            }.joined()
        }
        let cursorColor = Self.accessibleCursorColor(cursor, on: background)
        let size = String(format: "%.2f", locale: Locale(identifier: "en_US_POSIX"), options.fontSize)
        var lines = [
            "font-family = \(options.fontFamily)",
            "font-size = \(size)",
            "adjust-cell-height = \(options.lineHeightPercent)%",
            "foreground = \(hex(foreground))",
            "background = \(hex(background))",
            "background-opacity = 1",
            "cursor-color = \(hex(cursorColor))",
            "cursor-text = \(hex(background))",
            "cursor-style = \(options.cursor.rawValue)",
            "cursor-style-blink = \(blink)",
            "selection-background = \(hex(selection))",
            "selection-foreground = \(hex(selectionText ?? foreground))",
            "minimum-contrast = 4.5",
            "window-padding-x = \(options.paddingX)",
            "window-padding-y = \(options.paddingY)",
            "window-padding-balance = true",
            "window-padding-color = extend",
            "scrollback-limit = \(options.scrollbackBytes)",
            "unfocused-split-opacity = 0.85",
            "mouse-reporting = true",
            "mouse-hide-while-typing = true",
            "mouse-shift-capture = false",
            "link-url = true",
            "link-previews = true",
            "bell-features = no-audio",
            "clipboard-read = deny",
            "clipboard-write = deny",
            "clipboard-trim-trailing-spaces = true",
            "copy-on-select = \(options.copyOnSelect ? "clipboard" : "false")",
            "keybind = clear",
        ]
        if !options.ligatures {
            lines += ["font-feature = -calt", "font-feature = -liga", "font-feature = -dlig"]
        }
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
        let target: Double = relativeLuminance(background) > 0.179 ? 0 : 1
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
