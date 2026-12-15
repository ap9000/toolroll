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
            #expect(contrast(ToolrollPalette.onSignal, ToolrollPalette.signal) >= 4.5)
            #expect(contrast(ToolrollPalette.chatBubbleInk, ToolrollPalette.chatBubble) >= 4.5)
        }
    }
}
