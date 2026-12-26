import Foundation
import Testing
@testable import ToolrollShared

@Test("ToolrollAccent normalizes hex, defaults to Ink, and keeps WCAG contrast in light and dark")
func toolrollAccentDerivation() {
    #expect(ToolrollAccent.normalHex("#3B82F6") == "#3b82f6")
    #expect(ToolrollAccent.normalHex("abc") == "#aabbcc")
    #expect(ToolrollAccent.normalHex("not-a-hex") == nil)
    #expect(ToolrollAccent.isDefaultInk(ToolrollAccent.defaultHex))
    #expect(ToolrollAccent.tokens(for: ToolrollAccent.defaultHex) == nil)
    #expect(ToolrollAccent.label(for: ToolrollAccent.defaultHex) == "Ink (default)")
    #expect(ToolrollAccent.label(for: "#3b82f6") == "Blue")
    #expect(ToolrollAccent.label(for: "#22aa88") == "#22AA88")

    let paperDark = ToolrollAccentRGB(r: 0x2c / 255.0, g: 0x2c / 255.0, b: 0x2e / 255.0)
    for preset in ToolrollAccent.presets where !ToolrollAccent.isDefaultInk(preset.hex) {
        let tokens = ToolrollAccent.tokens(for: preset.hex)
        #expect(tokens != nil)
        if let tokens {
            #expect(ToolrollAccent.contrast(tokens.light.tint, tokens.light.soft) >= 4.49)
            #expect(ToolrollAccent.contrast(tokens.dark.tint, paperDark) >= 5.99)
        }
    }
}
