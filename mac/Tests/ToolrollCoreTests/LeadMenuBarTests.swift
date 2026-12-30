import CoreGraphics
import Foundation
import Testing
@testable import ToolrollCore

@Test("Lead menu bar default shortcut validates and splits into keycaps")
func leadMenuBarDefaultShortcut() {
    let settings = LeadMenuBarSettings.default
    #expect(settings.shortcut.validate() == nil)
    #expect(settings.shortcut.displayLabel == "⌥.")
    #expect(settings.keycapParts == ["⌥", "."])
    #expect(settings.shortcutTipDismissed == false)
}

@Test("Lead menu bar settings round-trip and repair invalid shortcuts on load")
func leadMenuBarSettingsStoreRoundTrip() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("toolroll-menubar-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let file = dir.appendingPathComponent("lead-menu-bar.json")
    let custom = LeadMenuBarSettings(
        enabled: true,
        shortcut: CardOverlayShortcut(keyCode: 37, carbonModifiers: CardOverlayShortcut.controlMask | CardOverlayShortcut.optionMask, keyLabel: "L"),
        shortcutTipDismissed: true
    )
    LeadMenuBarSettingsStore.save(custom, to: file)
    let loaded = LeadMenuBarSettingsStore.load(from: file)
    #expect(loaded == custom)
    #expect(loaded.keycapParts == ["⌃", "⌥", "L"])

    let bad = LeadMenuBarSettings(
        enabled: true,
        shortcut: CardOverlayShortcut(keyCode: 53, carbonModifiers: 0, keyLabel: "ESC"),
        shortcutTipDismissed: true
    )
    LeadMenuBarSettingsStore.save(bad, to: file)
    let repaired = LeadMenuBarSettingsStore.load(from: file)
    #expect(repaired.shortcut == LeadMenuBarSettings.defaultShortcut)
    #expect(repaired.shortcutTipDismissed == true)
}

@Test("Lead menu bar anchored panel centers under status item and clamps to screen bounds")
func leadMenuBarAnchoredFrameClamping() {
    let screen = CGRect(x: 0, y: 0, width: 1440, height: 875)
    let size = CGSize(width: 416, height: 220)

    let centerAnchor = CGRect(x: 700, y: 875, width: 28, height: 25)
    let centered = LeadMenuBarLayout.anchoredFrame(panelSize: size, anchorRect: centerAnchor, visibleFrame: screen)
    #expect(centered.midX == 714)
    #expect(centered.maxY == 875 - LeadMenuBarLayout.topGap)

    let rightEdgeAnchor = CGRect(x: 1400, y: 875, width: 28, height: 25)
    let clampedRight = LeadMenuBarLayout.anchoredFrame(panelSize: size, anchorRect: rightEdgeAnchor, visibleFrame: screen)
    #expect(clampedRight.maxX == screen.maxX - LeadMenuBarLayout.edgePadding)

    let leftEdgeAnchor = CGRect(x: 4, y: 875, width: 28, height: 25)
    let clampedLeft = LeadMenuBarLayout.anchoredFrame(panelSize: size, anchorRect: leftEdgeAnchor, visibleFrame: screen)
    #expect(clampedLeft.minX == screen.minX + LeadMenuBarLayout.edgePadding)

    let secondary = CGRect(x: -1130, y: -315, width: 980, height: 476)
    let stale = LeadMenuBarLayout.anchoredFrame(panelSize: CGSize(width: 416, height: 540),
                                              anchorRect: centerAnchor, visibleFrame: secondary)
    #expect(secondary.contains(stale))
    #expect(stale.maxY == secondary.maxY - LeadMenuBarLayout.topGap)
    let short = CGRect(x: -280, y: -200, width: 240, height: 140)
    #expect(short.contains(LeadMenuBarLayout.anchoredFrame(panelSize: size, anchorRect: nil, visibleFrame: short)))
}
