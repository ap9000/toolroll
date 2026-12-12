import Testing
import ToolrollSharedUI

@Test func contentPalettesAndStatusMarks() {
    #expect(Theme.allCases.first == .system)
    #expect(Set(Theme.allCases.map(\.name)).count == Theme.allCases.count)
    for theme in Theme.allCases {
        #expect(theme.colors.terminalAnsi.count == 16)
    }
    #expect(Vocabulary.Status.complete.filled)
    #expect(!Vocabulary.Status.ready.filled)
    #expect(Vocabulary.Status.ready.sf != Vocabulary.Status.complete.sf)
}

#if os(macOS)
import AppKit
import SwiftUI

@Test @MainActor func contentPalettesHaveResolvedInk() throws {
    for theme in Theme.allCases {
        let colors = theme.colors
        for appearance in [NSAppearance.Name.aqua, .darkAqua] {
            let mode = try #require(NSAppearance(named: appearance))
            mode.performAsCurrentDrawingAppearance {
                let paper = NSColor(colors.surfaceContent).usingColorSpace(.sRGB)!
                let luminance = { (color: NSColor) in
                    ToolrollColor.relativeLuminance(r: color.redComponent, g: color.greenComponent, b: color.blueComponent)
                }
                for color in [colors.syntaxKeyword, colors.syntaxString, colors.syntaxComment, colors.syntaxFunction, colors.syntaxNumber] {
                    let ink = NSColor(color).usingColorSpace(.sRGB)!
                    let a = luminance(ink), b = luminance(paper)
                    #expect((max(a,b) + 0.05) / (min(a,b) + 0.05) >= 4.5)
                }
            }
        }
    }
}
#endif
