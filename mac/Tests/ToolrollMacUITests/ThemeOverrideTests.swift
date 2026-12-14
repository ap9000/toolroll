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
