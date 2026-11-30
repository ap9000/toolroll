import Foundation
import Testing
@testable import ToolrollCompanionCore

@Test("SignalAccent normalizes hex, defaults to Ink, and keeps WCAG contrast in light and dark")
func signalAccentDerivation() {
    #expect(SignalAccent.normalHex("#3B82F6") == "#3b82f6")
    #expect(SignalAccent.normalHex("abc") == "#aabbcc")
    #expect(SignalAccent.normalHex("not-a-hex") == nil)
    #expect(SignalAccent.isDefaultInk(SignalAccent.defaultHex))
    #expect(SignalAccent.tokens(for: SignalAccent.defaultHex) == nil)
    #expect(SignalAccent.label(for: SignalAccent.defaultHex) == "Ink (default)")
    #expect(SignalAccent.label(for: "#3b82f6") == "Signal blue")
    #expect(SignalAccent.label(for: "#22aa88") == "#22AA88")

    let paperDark = SignalAccentRGB(r: 0x16 / 255.0, g: 0x16 / 255.0, b: 0x16 / 255.0)
    for preset in SignalAccent.presets where !SignalAccent.isDefaultInk(preset.hex) {
        let tokens = SignalAccent.tokens(for: preset.hex)
        #expect(tokens != nil)
        if let tokens {
            #expect(SignalAccent.contrast(tokens.light.signal, tokens.light.soft) >= 4.49)
            #expect(SignalAccent.contrast(tokens.dark.signal, paperDark) >= 5.99)
        }
    }
}
