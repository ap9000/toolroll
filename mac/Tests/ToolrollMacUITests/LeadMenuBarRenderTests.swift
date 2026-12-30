import AppKit
import SwiftUI
import Testing
import ToolrollCore
import ToolrollSharedUI
@testable import ToolrollApp

@MainActor
@Test("Lead menu bar companion renders cleanly in compact and expanded states across dark and light schemes")
func leadMenuBarStatesRender() throws {
    let store = WorkbenchStore()
    store.leadChat = DemoFixtures.leadChat
    let controller = LeadMenuBarController.shared

    let cases: [(name: String, scheme: ColorScheme, expanded: Bool, height: CGFloat)] = [
        ("menubar-dark-compact.png", .dark, false, 290),
        ("menubar-dark-expanded.png", .dark, true, 560),
        ("menubar-light-compact.png", .light, false, 290),
        ("menubar-light-expanded.png", .light, true, 560),
    ]

    let outDir = ProcessInfo.processInfo.environment["TOOLROLL_RENDER_OUT"]

    let savedAppearance = NSApp?.appearance
    defer { NSApp?.appearance = savedAppearance }

    for item in cases {
        controller.isExpanded = item.expanded
        controller.showingNeeds = false
        let targetAppearance = NSAppearance(named: item.scheme == .dark ? .darkAqua : .aqua)
        NSApp?.appearance = targetAppearance

        let backdrop = ZStack(alignment: .top) {
            LinearGradient(
                colors: item.scheme == .dark
                    ? [Color(red: 0.10, green: 0.11, blue: 0.13), Color(red: 0.05, green: 0.06, blue: 0.08)]
                    : [Color(red: 0.87, green: 0.90, blue: 0.95), Color(red: 0.78, green: 0.82, blue: 0.89)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )

            VStack(spacing: 0) {
                HStack {
                    Spacer()
                    Image(systemName: "chevron.up")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(item.scheme == .dark ? Color.white : Color.black)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 4)
                        .background(
                            (item.scheme == .dark ? Color.white.opacity(0.18) : Color.black.opacity(0.10)),
                            in: Capsule()
                        )
                    Spacer()
                }
                .frame(height: 28)
                .background(item.scheme == .dark ? Color.black.opacity(0.40) : Color.white.opacity(0.65))

                LeadMenuBarView(store: store, controller: controller)
                    .padding(.top, 8)
                    .padding(.horizontal, 20)
            }
        }
        .frame(width: 472, height: item.height)
        .foregroundStyle(ToolrollPalette.ink)
        .tint(ToolrollPalette.tint)
        .environment(\.colorScheme, item.scheme)

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 472, height: item.height),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        window.appearance = NSAppearance(named: item.scheme == .dark ? .darkAqua : .aqua)
        window.backgroundColor = .clear
        window.isOpaque = false

        let host = NSHostingView(rootView: backdrop)
        host.frame = NSRect(x: 0, y: 0, width: 472, height: item.height)
        host.appearance = window.appearance
        window.contentView = host
        window.orderFront(nil)
        host.layoutSubtreeIfNeeded()
        host.displayIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.08))
        host.layoutSubtreeIfNeeded()
        host.displayIfNeeded()

        let rep = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.effectiveAppearance.performAsCurrentDrawingAppearance {
            host.cacheDisplay(in: host.bounds, to: rep)
        }
        if #available(macOS 26, *) {
            try captureLeadGlass(in: host, bitmap: rep)
        }
        let png = try #require(rep.representation(using: .png, properties: [:]))
        #expect(png.count > 8_000)

        if let outDir {
            try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
            try png.write(to: URL(fileURLWithPath: outDir).appendingPathComponent(item.name))
        }
        window.orderOut(nil)
    }
}

@available(macOS 26, *)
@MainActor
private func captureLeadGlass(in root: NSView, bitmap: NSBitmapImageRep) throws {
    let context = try #require(NSGraphicsContext(bitmapImageRep: bitmap)).cgContext
    let scale = CGFloat(bitmap.pixelsWide) / root.bounds.width
    context.scaleBy(x: scale, y: scale)
    func capture(_ view: NSView) throws {
        guard !view.isHidden, !view.visibleRect.isEmpty else { return }
        if let glass = view as? NSGlassEffectView, let content = glass.contentView {
            content.appearance = root.effectiveAppearance
            content.layoutSubtreeIfNeeded()
            content.displayIfNeeded()
            let rep = try #require(content.bitmapImageRepForCachingDisplay(in: content.bounds))
            content.effectiveAppearance.performAsCurrentDrawingAppearance {
                content.cacheDisplay(in: content.bounds, to: rep)
            }
            var box = content.convert(content.bounds, to: root)
            if root.isFlipped { box.origin.y = root.bounds.height - box.maxY }
            context.saveGState()
            context.addPath(CGPath(roundedRect: box, cornerWidth: glass.cornerRadius, cornerHeight: glass.cornerRadius, transform: nil))
            context.clip()
            context.draw(try #require(rep.cgImage), in: box)
            context.restoreGState()
        } else {
            for subview in view.subviews { try capture(subview) }
        }
    }
    try capture(root)
}
