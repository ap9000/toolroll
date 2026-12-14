import Testing
import ToolrollSharedUI

@Test func contentPalettesAndStatusMarks() {
    #expect(Theme.allCases.first == .system)
    #expect(Set(Theme.allCases.map(\.name)).count == Theme.allCases.count)
    for theme in Theme.allCases {
        #expect(theme.colors.terminalAnsi.count == 16)
    }
    #expect(Vocabulary.Status.building.filled)
    #expect(Vocabulary.Status.needsYou.filled)
    #expect(Vocabulary.Status.failed.filled)
    #expect(Vocabulary.Status.complete.filled)
    #expect(!Vocabulary.Status.waiting.filled)
    #expect(WorkTone.neutral.systemImage == nil)
    #expect(Set([WorkTone.live, .needs, .failed, .done].compactMap(\.systemImage)).count == 4)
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

import ToolrollShared

@Test func appearanceSelection() {
    var choice = AppearancePreference.legacy(theme: "dark", glass: true)
    #expect(choice.palette == .system && choice.colorScheme == .dark)
    choice.select(.nightFerry)
    #expect(choice.accentChoice == .theme && choice.palette == .nightFerry)
    #expect(choice.style(reduced: true) == .classic && choice.style(reduced: false) == .glass)
    choice.accent = "system"
    choice.select(.fernPrint)
    #expect(choice.accentChoice == .system && choice.colorScheme == .dark)
    #expect(AppearancePreference(theme: "gone").palette == .system)
}

@Test @MainActor func setupPreviewsStayLocalUntilConfirmed() async {
    let model = AppearanceModel()
    await model.connect(session: "local", firstRun: true) { value, _ in
        if value != nil { throw CancellationError() }
        return AppearancePreference()
    }
    #expect(model.customizing)
    model.change(AppearancePreference(theme: "salt-air", scheme: "dark"))
    #expect(model.value.palette == .saltAir && !model.finishing)
    model.later()
    #expect(!model.customizing && model.value == AppearancePreference())
}
