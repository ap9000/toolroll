import CoreGraphics
import ImageIO
import Observation
import Testing
import SwiftUI
@testable import ToolrollShared
@testable import ToolrollSharedUI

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

@Test @MainActor func primaryButtonsAndSentMessages() {
    for scheme in [ColorScheme.light, .dark] {
        var env = EnvironmentValues()
        env.colorScheme = scheme
        func contrast(_ text: Color, _ fill: Color) -> Double {
            func light(_ color: Color) -> Double {
                let c = color.resolve(in: env)
                return ToolrollColor.relativeLuminance(r: Double(c.red), g: Double(c.green), b: Double(c.blue)) + 0.05
            }
            let a = light(text), b = light(fill)
            return max(a, b) / min(a, b)
        }
        for surface in [DesignTokens.surfaceWindow, DesignTokens.surfaceCell] {
            for text in [DesignTokens.textPrimary, DesignTokens.textSecondaryOpaque, DesignTokens.textWorking,
                         DesignTokens.textNeeds, DesignTokens.textDone, DesignTokens.textFailed] {
                #expect(contrast(text, surface) >= 4.5, "Thread and crew text in \(scheme)")
            }
        }
        for (id, ink) in DesignTokens.brands {
            for surface in [DesignTokens.surfaceWindow, DesignTokens.surfaceCell, DesignTokens.surfaceRaised, DesignTokens.surfaceField] {
                let backing = (CrewFace.backing(for: id, scheme: scheme) ?? .clear).resolve(in: env)
                let base = surface.resolve(in: env)
                func mix(_ top: Float, _ bottom: Float) -> Double {
                    Double(top * backing.opacity + bottom * (1 - backing.opacity))
                }
                let fill = Color(.sRGB, red: mix(backing.red, base.red), green: mix(backing.green, base.green),
                                 blue: mix(backing.blue, base.blue))
                #expect(contrast(ink, fill) >= 3, "Provider \(id) in \(scheme)")
            }
        }
        let question = DesignTokens.surfaceQuestion
        #expect(contrast(.primary, question) >= 4.5)
        let background = question.resolve(in: env)
        let ink = Color.primary.resolve(in: env)
        func composite(_ text: Float, _ fill: Float) -> Double {
            Double(text * 0.74 + fill * 0.26)
        }
        let muted = Color(.sRGB, red: composite(ink.red, background.red), green: composite(ink.green, background.green),
                          blue: composite(ink.blue, background.blue))
        #expect(contrast(muted, question) >= 4.5)
        for theme in Theme.allCases {
            let colors = theme.colors
            let accent = AppearancePreference(theme: theme.rawValue).action
            let pair = colors.buttons.pair(.primary, accent: accent, cell: colors.surfaceCell, in: env)
            #expect(contrast(pair.text, pair.fill) >= 4.5, "\(theme) \(scheme)")
            let bubble = theme.sentMessageFill(in: env)
            #expect(contrast(DesignTokens.textPrimary, bubble) >= 4.5, "\(theme) \(scheme)")
            if theme == .system {
                #expect(bubble == DesignTokens.messageSent)
                #if os(iOS)
                #expect(pair.text == Color.white)
                #endif
            } else {
                #expect(pair.fill == accent)
                #expect(pair.text == (scheme == .light ? Color.white : Color.black))
                #expect(bubble.resolve(in: env) != DesignTokens.messageSent.resolve(in: env))
            }
        }

        // Cover iPhone blues even on a Mac with a different system accent.
        let blue = ToolrollColor.hex(scheme == .light ? 0x007aff : 0x0a84ff)
        let brighterBlue = ToolrollColor.hex(scheme == .light ? 0x0088ff : 0x0091ff)
        let yellow = ToolrollColor.hex(0xffcc00)
        for style in ["solid", "glass"] {
            let buttons = ButtonTheme(["buttons.style": style])
            for accent in [blue, brighterBlue] {
                let pair = buttons.pair(.primary, accent: accent, cell: .white, in: env)
                #expect(pair.text == Color.white)
                #expect((4.5...4.55).contains(contrast(pair.text, pair.fill)))
                let rgb = pair.fill.resolve(in: env), source = accent.resolve(in: env)
                #expect(abs(rgb.green / rgb.blue - source.green / source.blue) < 0.001)
                func rounded(_ c: Float) -> Double { (Double(c) * 255).rounded() / 255 }
                let displayed = Color(.sRGB, red: rounded(rgb.red), green: rounded(rgb.green), blue: rounded(rgb.blue))
                #expect(contrast(pair.text, displayed) >= 4.5)
            }
            let bright = buttons.pair(.primary, accent: yellow, cell: .white, in: env)
            #expect(bright.fill == yellow && bright.text == Color.black)
            #expect(contrast(bright.text, bright.fill) >= 4.5)
        }
        let fixed = ButtonTheme(["button.primary.fill": "#007aff"]).pair(.primary, accent: yellow, cell: .white, in: env)
        #expect(fixed.fill == ToolrollColor.hex(0x007aff) && fixed.text == Color.black)
        let custom = ButtonTheme(["button.primary.text": "#000000"]).pair(.primary, accent: blue, cell: .white, in: env)
        #expect(custom.fill == blue && custom.text == ToolrollColor.hex(0))
    }
}

#if os(macOS)
import AppKit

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

@Test @MainActor func sessionUsageBoxIsolatesRunsAndClearsOnScopeOrFailure() {
    @MainActor final class Flag { var value = false }
    let box = SessionUsageBox()
    box.reset(owner: "mac-a")
    let u1 = SessionUsage(cpuPercent: 12.0, rssBytes: 100_000_000)
    let u2 = SessionUsage(cpuPercent: 25.0, rssBytes: 200_000_000)
    box.apply([1: u1, 2: u2], for: "mac-a")
    #expect(box.reading(for: 1, scope: "mac-a") == u1)
    #expect(box.reading(for: 1, scope: "mac-b") == nil)
    #expect(box.reading(for: 1, scope: nil) == nil)

    let changed = Flag()
    let read1 = withObservationTracking {
        box.reading(for: 1, scope: "mac-a")
    } onChange: {
        MainActor.assumeIsolated { changed.value = true }
    }
    #expect(read1 == u1)
    box.apply([1: u1, 2: SessionUsage(cpuPercent: 80.0, rssBytes: 250_000_000)], for: "mac-a")
    #expect(!changed.value)

    let u1Next = SessionUsage(cpuPercent: 40.0, rssBytes: 110_000_000)
    box.apply([1: u1Next, 2: SessionUsage(cpuPercent: 80.0, rssBytes: 250_000_000)], for: "mac-a")
    #expect(changed.value)
    #expect(box.reading(for: 1, scope: "mac-a") == u1Next)

    box.apply([:], for: "mac-a")
    #expect(box.reading(for: 1, scope: "mac-a") == nil)
    box.apply([1: u1], for: "mac-a")
    box.reset(owner: nil)
    box.apply([1: u1], for: "mac-a")
    #expect(box.reading(for: 1, scope: "mac-a") == nil)
    box.reset(owner: "mac-b")
    box.apply([1: u2], for: "mac-b")
    box.apply([1: u1], for: "mac-a")
    #expect(box.reading(for: 1, scope: "mac-b") == u2)
    #expect(box.reading(for: 1, scope: "mac-a") == nil)
    box.apply([2: u1], for: "mac-b")
    #expect(box.reading(for: 1, scope: "mac-b") == nil)
    #expect(box.reading(for: 2, scope: "mac-b") == u1)
}

@Test func homeFigureRejectsInvalidAndCancelledResults() async throws {
    let cs = CGColorSpace(name: CGColorSpace.sRGB)!
    let ctx = try #require(CGContext(data: nil, width: 4, height: 4, bitsPerComponent: 8, bytesPerRow: 16,
                                     space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
    let cg = try #require(ctx.makeImage())
    let buffer = try #require(CFDataCreateMutable(nil, 0))
    let dest = try #require(CGImageDestinationCreateWithData(buffer, "public.png" as CFString, 1, nil))
    CGImageDestinationAddImage(dest, cg, nil)
    #expect(CGImageDestinationFinalize(dest))

    let decoded = await HomeFigure.decode(data: buffer as Data, caption: "Result")
    #expect(decoded?.caption == "Result")
    #expect(decoded?.image.width == 4 && decoded?.image.height == 4)
    let invalid = await HomeFigure.decode(data: Data("not-an-image".utf8), caption: "Bad")
    #expect(invalid == nil)
    let data = buffer as Data
    let cancelled = await Task {
        withUnsafeCurrentTask { $0?.cancel() }
        return await HomeFigure.decode(data: data, caption: "Old result")
    }.value
    #expect(cancelled == nil)
}

@Test func appearanceThemeGridNavigation() {
    #expect(AppearancePicker.gridColumnCount(for: 140) == 1)
    #expect(AppearancePicker.gridColumnCount(for: 268) == 2)
    #expect(AppearancePicker.gridColumnCount(for: 408) == 3)

    #expect(AppearancePicker.nextThemeIndex(current: 0, count: 7, columns: 3, move: .down) == 3)
    #expect(AppearancePicker.nextThemeIndex(current: 3, count: 7, columns: 3, move: .down) == 6)
    #expect(AppearancePicker.nextThemeIndex(current: 6, count: 7, columns: 3, move: .down) == 0)
    #expect(AppearancePicker.nextThemeIndex(current: 0, count: 7, columns: 3, move: .up) == 6)
    #expect(AppearancePicker.nextThemeIndex(current: 1, count: 7, columns: 3, move: .up) == 4)
    #expect(AppearancePicker.nextThemeIndex(current: 1, count: 7, columns: 3, move: .down) == 4)
    #expect(AppearancePicker.nextThemeIndex(current: 4, count: 7, columns: 3, move: .down) == 1)
    #expect(AppearancePicker.nextThemeIndex(current: 0, count: 7, columns: 3, move: .left) == 6)
    #expect(AppearancePicker.nextThemeIndex(current: 6, count: 7, columns: 3, move: .right) == 0)
}

@Test func retiredThemeMigration() {
    #expect(AppearancePreference.resolvedTheme("apricot-press") == .flexoki)
    #expect(AppearancePreference.resolvedTheme("orchard-blush") == .rosePine)
    #expect(AppearancePreference.resolvedTheme("unknown-retired") == .system)
    #expect(AppearancePreference.legacy(theme: "apricot-press", glass: true).theme == "flexoki")
    #expect(AppearancePreference.legacy(theme: "orchard-blush", glass: false).theme == "rose-pine")
}

#if os(iOS)
import UIKit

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
