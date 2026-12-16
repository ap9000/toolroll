import Foundation
import SwiftUI
import Testing
import ToolrollCore
import ToolrollSharedUI
@testable import ToolrollApp

@Test("A workspace theme recolours the app key by key, and the rest keep the design tokens")
func workspaceThemeOverridesPalette() throws {
    let config = WorkspaceThemeStore.parse(toml: """
    theme = "studio"

    [themes.studio]
    base = "light"
    field = "#f4efe6"
    paper = "#fffaf2"
    ink = "#2b2118"
    """)
    let custom = try #require(config.effectiveCustomPalette)
    #expect(custom.fill == "#f4efe6")
    #expect(ToolrollPalette.themed(custom, \.fill, DesignTokens.surfaceField) == Color(themeHex: "#f4efe6"))
    #expect(ToolrollPalette.themed(custom, \.paper, DesignTokens.surfaceCell) == Color(themeHex: "fffaf2"))
    #expect(ToolrollPalette.themed(custom, \.ground, DesignTokens.surfaceWindow) == DesignTokens.surfaceWindow)
    #expect(ToolrollPalette.themed(nil, \.fill, DesignTokens.surfaceField) == DesignTokens.surfaceField)
    #expect(Color(themeHex: "#abc") == Color(themeHex: "#aabbcc"))
    #expect(Color(themeHex: "not-a-colour") == nil)
}

@Test("A named workspace theme keeps its shared surfaces wherever the file has no valid override")
func namedWorkspaceSurfaces() throws {
    let config = WorkspaceThemeStore.parse(toml: """
    theme = "night-ferry"
    [colors]
    field = "#abc"
    raised = "invalid"
    """)
    #expect(config.localAppearance.palette == .nightFerry)
    let base = config.localAppearance.palette.colors
    let colors = ToolrollPalette.applying(try #require(config.effectiveCustomPalette), to: base)
    #expect(colors.surfaceField == Color(themeHex: "#abc"))
    #expect(colors.surfaceWindow == base.surfaceWindow)
    #expect(colors.surfaceCell == base.surfaceCell)
    #expect(colors.surfaceRaised == base.surfaceRaised)
    #expect(colors.terminalBackground == base.terminalBackground)
}

@MainActor
@Test("Mac text and theme actions keep AA contrast across the workspace surfaces")
func workspaceContrast() throws {
    let model = WorkspaceThemeEngine.shared.appearance
    let prior = model.value
    defer { model.preview(prior) }
    for theme in Theme.allCases where theme != .system {
        model.preview(.init(theme: theme.rawValue))
        for scheme in [ColorScheme.light, .dark] {
            var environment = EnvironmentValues()
            environment.colorScheme = scheme
            func contrast(_ text: Color, _ background: Color) -> Double {
                let bg = background.resolve(in: environment)
                let fg = text.resolve(in: environment)
                func blend(_ a: Float, _ b: Float) -> Double { Double(a * fg.opacity + b * (1 - fg.opacity)) }
                let a = ToolrollColor.relativeLuminance(r: blend(fg.red, bg.red), g: blend(fg.green, bg.green), b: blend(fg.blue, bg.blue))
                let b = ToolrollColor.relativeLuminance(r: Double(bg.red), g: Double(bg.green), b: Double(bg.blue))
                return (max(a, b) + 0.05) / (min(a, b) + 0.05)
            }
            let surfaces = [ToolrollPalette.ground, ToolrollPalette.paper, ToolrollPalette.raised, ToolrollPalette.field]
            let shared = theme.colors
            let expected = [shared.surfaceWindow, shared.surfaceCell, shared.surfaceRaised, shared.surfaceField]
            for (surface, token) in zip(surfaces, expected) {
                #expect(surface.resolve(in: environment) == token.resolve(in: environment))
                for text in [ToolrollPalette.ink, ToolrollPalette.muted, ToolrollPalette.signal] {
                    #expect(contrast(text, surface) >= 4.5, "\(theme) \(scheme)")
                }
            }
            for role in [ButtonTheme.Role.primary, .secondary, .stop] {
                let pair = shared.buttons.pair(role, accent: ToolrollPalette.signal, cell: shared.surfaceCell, in: environment)
                #expect(contrast(pair.text, pair.fill) >= 4.5)
                if role == .stop {
                    let red = pair.text.resolve(in: environment)
                    #expect(red.red > red.green && red.red > red.blue)
                }
            }
            #expect(contrast(ToolrollPalette.onSignal, ToolrollPalette.signal) >= 4.5)
            #expect(contrast(ToolrollPalette.chatBubbleInk, ToolrollPalette.chatBubble) >= 4.5)
        }
    }
}

@MainActor
@Test("Live button settings merge by scheme, reject invalid entries and correct contrast after applying the saved accent")
func workspaceButtons() throws {
    let config = WorkspaceThemeStore.parse(toml: """
    theme = "studio"
    [themes.studio]
    buttons.shape = "rounded"
    buttons.style = "glass"
    button.primary.fill = "#ffffff"
    button.primary.text = "#ededed"
    dark.button.primary.fill = "#000000"
    dark.button.primary.text = "#111111"
    button.secondary.fill = "#222222"
    button.secondary.text = "#fafafa"
    button.stop.fill = "#ffe0e0"
    button.stop.text = "#910000"
    [colors]
    buttons.shape = "square"
    buttons.style = "glossy"
    button.secondary.fill = "#123"
    """)
    let palette = try #require(config.effectiveCustomPalette)
    let buttons = ToolrollPalette.applying(palette, to: Theme.system.colors).buttons
    #expect(buttons.shape == .square && buttons.style == .glass)
    #expect(ButtonTheme(["buttons.shape": "circle", "buttons.style": "satin", "button.stop.fill": "#GG0000"]) == ButtonTheme())
    for scheme in [ColorScheme.light, .dark] {
        var env = EnvironmentValues()
        env.colorScheme = scheme
        let primary = buttons.pair(.primary, accent: .blue, cell: .white, in: env)
        #expect(primary.fill == ToolrollColor.hex(scheme == .dark ? 0 : 0xffffff))
        #expect(primary.text == (scheme == .dark ? Color.white : Color.black))
        let quiet = buttons.pair(.secondary, accent: .blue, cell: .white, in: env)
        #expect(quiet.fill == ToolrollColor.hex(0x222222) && quiet.text == ToolrollColor.hex(0xfafafa))
        let stop = buttons.pair(.stop, accent: .blue, cell: .white, in: env)
        #expect(stop.fill == ToolrollColor.hex(0xffe0e0) && stop.text == ToolrollColor.hex(0x910000))
        let original = Theme.saltAir.colors.buttons
        #expect(original.shape == .capsule && original.style == .solid)
        let deepPurple = ToolrollColor.hex(0x6140ab)
        #expect(original.pair(.primary, accent: deepPurple, cell: .white, in: env).fill == deepPurple)
        let purple = original.pair(.primary, accent: .purple, cell: .white, in: env)
        let source = Color.purple.resolve(in: env), fill = purple.fill.resolve(in: env)
        #expect(purple.text == Color.white)
        #expect(abs(fill.red / fill.blue - source.red / source.blue) < 0.001)
        #expect(abs(fill.green / fill.blue - source.green / source.blue) < 0.001)
        let light = ToolrollColor.relativeLuminance(r: Double(fill.red), g: Double(fill.green), b: Double(fill.blue))
        #expect(1.05 / (light + 0.05) >= 4.5)
        let soft = ButtonTheme(["buttons.style": "soft"]).pair(.primary, accent: .blue, cell: .white, in: env)
        #expect(soft.fill != Color.blue)
    }
}
