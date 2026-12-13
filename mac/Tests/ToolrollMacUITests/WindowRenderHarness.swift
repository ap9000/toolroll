import AppKit
import SwiftUI
import Testing
import ToolrollCore
@testable import ToolrollApp

/// Draws real windows offscreen with demo data when TOOLROLL_WINDOW_OUT names a folder, for design review.
@MainActor
@Test("Main and Settings windows draw offscreen with demo data")
func renderWindowsForReview() async throws {
    guard let out = ProcessInfo.processInfo.environment["TOOLROLL_WINDOW_OUT"] else { return }
    try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
    let shots: [(String, CGSize, (WorkbenchStore) -> AnyView, (WorkbenchStore) -> Void)] = [
        ("main", CGSize(width: 1280, height: 820), { AnyView(MainWorkbenchView(store: $0)) }, { _ in }),
        ("settings-general", CGSize(width: 820, height: 600), { AnyView(WorkbenchSettings(store: $0)) }, { $0.settingsPane = .general }),
        ("settings-agents", CGSize(width: 820, height: 600), { AnyView(WorkbenchSettings(store: $0)) }, { $0.settingsPane = .agents }),
    ]
    for (name, size, view, prepare) in shots {
        for (mode, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
            let store = WorkbenchStore(demoMode: true)
            store.isSetupOpen = false
            prepare(store)
            let window = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                                  styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                                  backing: .buffered, defer: false)
            window.appearance = NSAppearance(named: appearance)
            window.titlebarAppearsTransparent = true
            window.contentView = NSHostingView(rootView: view(store))
            window.setFrameOrigin(NSPoint(x: -20_000, y: -20_000))
            window.orderFrontRegardless()
            try await Task.sleep(for: .milliseconds(3000))
            guard let frame = window.contentView?.superview else { continue }
            frame.wantsLayer = true
            frame.layoutSubtreeIfNeeded()
            frame.displayIfNeeded()
            let scale = window.backingScaleFactor
            guard let layer = frame.layer,
                  let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(frame.bounds.width * scale),
                                             pixelsHigh: Int(frame.bounds.height * scale), bitsPerSample: 8, samplesPerPixel: 4,
                                             hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
                  let context = NSGraphicsContext(bitmapImageRep: rep) else { continue }
            context.cgContext.scaleBy(x: scale, y: scale)
            NSAppearance(named: appearance)?.performAsCurrentDrawingAppearance {
                layer.render(in: context.cgContext)
            }
            if let png = rep.representation(using: .png, properties: [:]) {
                try png.write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name)-\(mode).png"))
            }
            window.orderOut(nil)
        }
    }
}
