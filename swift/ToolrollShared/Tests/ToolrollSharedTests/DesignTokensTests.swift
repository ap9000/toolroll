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
    let luminance = { (color: NSColor) in
        ToolrollColor.relativeLuminance(r: color.redComponent, g: color.greenComponent, b: color.blueComponent)
    }
    let contrast = { (a: NSColor, b: NSColor) in
        let la = luminance(a), lb = luminance(b)
        return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
    }
    for theme in Theme.allCases {
        let colors = theme.colors
        for appearance in [NSAppearance.Name.aqua, .darkAqua] {
            let mode = try #require(NSAppearance(named: appearance))
            mode.performAsCurrentDrawingAppearance {
                let paper = NSColor(colors.surfaceContent).usingColorSpace(.sRGB)!
                for color in [colors.syntaxKeyword, colors.syntaxString, colors.syntaxComment, colors.syntaxFunction, colors.syntaxNumber] {
                    let ink = NSColor(color).usingColorSpace(.sRGB)!
                    #expect(contrast(ink, paper) >= 4.5)
                }
                let window = NSColor(colors.surfaceWindow).usingColorSpace(.sRGB)!
                let cell = NSColor(colors.surfaceCell).usingColorSpace(.sRGB)!
                let raised = NSColor(colors.surfaceRaised).usingColorSpace(.sRGB)!
                let field = NSColor(colors.surfaceField).usingColorSpace(.sRGB)!
                let primary = NSColor(DesignTokens.textPrimary).usingColorSpace(.sRGB)!
                let tint = NSColor(colors.tint).usingColorSpace(.sRGB)!
                if theme != .system {
                    let composer = NSColor(colors.composerFill(appearance == .aqua ? .light : .dark)).usingColorSpace(.sRGB)!
                    #expect(contrast(composer, window) >= 1.08, "\(theme) \(appearance) composer and attach circle")
                    #expect(window != cell)
                    #expect(cell != raised)
                    for surface in [window, cell, raised, field] {
                        #expect(contrast(primary, surface) >= 4.5)
                        #expect(contrast(tint, surface) >= 4.5)
                    }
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

#if os(iOS)
import UIKit
import SwiftUI

@Test @MainActor func composerSurfaces() {
    for theme in Theme.allCases {
        let colors = theme.colors
        for scheme in [ColorScheme.light, .dark] {
            let traits = UITraitCollection(userInterfaceStyle: scheme == .light ? .light : .dark)
            traits.performAsCurrent {
                func rgb(_ color: Color) -> (Double, Double, Double, Double) {
                    var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
                    #expect(UIColor(color).resolvedColor(with: traits).getRed(&r, green: &g, blue: &b, alpha: &a))
                    return (r, g, b, a)
                }
                let (wr, wg, wb, _) = rgb(colors.surfaceWindow)
                let (cr, cg, cb, _) = rgb(colors.surfaceCell)
                let (r, g, b, a) = rgb(colors.composerFill(scheme))
                let window = ToolrollColor.relativeLuminance(r: wr, g: wg, b: wb)
                let fill = ToolrollColor.relativeLuminance(r: a*r + (1-a)*cr, g: a*g + (1-a)*cg, b: a*b + (1-a)*cb)
                #expect((max(fill, window) + 0.05) / (min(fill, window) + 0.05) >= 1.08)
            }
        }
    }
}
#endif
