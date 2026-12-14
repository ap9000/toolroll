import AppKit
import SwiftUI
import Testing
import ToolrollCore
@testable import ToolrollApp
import ToolrollRoadmapUI

@MainActor
@Test("Main and Settings windows draw offscreen with demo data")
func renderWindowsForReview() async throws {
    guard let out = ProcessInfo.processInfo.environment["TOOLROLL_WINDOW_OUT"] else { return }
    let only = ProcessInfo.processInfo.environment["TOOLROLL_WINDOW_ONLY"]
    try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
    let shots: [(String, CGSize, (WorkbenchStore) -> AnyView, (WorkbenchStore) -> Void)] = [
        ("main", CGSize(width: 1280, height: 820), { AnyView(MainWorkbenchView(store: $0)) }, { _ in }),
        ("roadmap", CGSize(width: 1100, height: 820), { s in AnyView(RoadmapWorkspaceView(controller: s.roadmapController, onSelectItem: { _ in }, onToggleInspector: {}, onOpenCommandPalette: {}, onOpenTask: { _ in }).background(ToolrollPalette.ground)) }, { _ in }),
        ("fleet", CGSize(width: 1100, height: 820), { AnyView(LiveFleetView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("archive", CGSize(width: 1100, height: 820), { AnyView(ArchiveView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("canvas", CGSize(width: 1100, height: 820), { AnyView(CanvasWorkspaceView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("automations", CGSize(width: 1100, height: 820), { AnyView(AutomationsView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("settings-appearance", CGSize(width: 640, height: 720), { AnyView(AppearanceSettings(store: $0)) }, { _ in }),
        ("settings-agents-form", CGSize(width: 640, height: 720), { s in AnyView(Form { SetupSections(store: s) }.formStyle(.grouped)) }, { _ in }),
        ("sheet-newtask", CGSize(width: 620, height: 560), { AnyView(NewTaskSheet(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("sheet-pair", CGSize(width: 560, height: 560), { AnyView(PairWorkspaceSheet(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("sheet-fork", CGSize(width: 560, height: 520), { AnyView(ForkTaskSheet(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("flow-decision", CGSize(width: 520, height: 470), { s in
            let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
                .appendingPathComponent("ToolrollCoreTests/Fixtures/flow-view-demo.json")
            let view = try! JSONDecoder().decode(FlowDecisionView.self, from: Data(contentsOf: url))
            let session = FlowDecisionSession(flow: view.flow, card: view.cards.first { $0.id == 6 }!)
            return AnyView(FlowDecisionSheet(store: s, session: session))
        }, { _ in }),
        ("home", CGSize(width: 1000, height: 820), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("lead", CGSize(width: 1000, height: 820), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, { $0.openLeadCanvas() }),
        ("lead-past", CGSize(width: 1000, height: 640), { AnyView(WorkHomeView(store: $0).background(ToolrollPalette.ground)) }, { s in s.openLeadCanvas(); s.pastLeadChat = DemoFixtures.pastLeadChat }),
        ("sidebar", CGSize(width: 300, height: 820), { AnyView(InboxSidebarView(store: $0).background(ToolrollPalette.ground)) }, { _ in }),
        ("settings-general", CGSize(width: 820, height: 600), { AnyView(WorkbenchSettings(store: $0)) }, { $0.settingsPane = .general }),
        ("settings-agents", CGSize(width: 820, height: 600), { AnyView(WorkbenchSettings(store: $0)) }, { $0.settingsPane = .agents }),
        ("settings-notifications", CGSize(width: 820, height: 600), { AnyView(WorkbenchSettings(store: $0)) }, { $0.settingsPane = .notifications }),
        ("thread-panes", CGSize(width: 1120, height: 760), { s in
            AnyView(PaneSplitCanvasView(store: s) {
                if let chat = DemoFixtures.directChatThreads.first {
                    AgentChatView(store: s, thread: chat)
                } else {
                    WorkHomeView(store: s)
                }
            })
        }, { s in
            if let chat = DemoFixtures.directChatThreads.first {
                s.selectChatThread(chat.id)
            }
            s.splitPaneRight()
            s.splitPaneDown()
        }),
        ("terminal-panes", CGSize(width: 1120, height: 760), { s in
            AnyView(PaneSplitCanvasView(store: s) {
                if let chat = DemoFixtures.directChatThreads.first {
                    AgentChatView(store: s, thread: chat)
                } else {
                    WorkHomeView(store: s)
                }
            })
        }, { s in
            if let chat = DemoFixtures.directChatThreads.first {
                s.selectChatThread(chat.id)
            }
            s.splitPane(axis: .horizontal, content: .terminal(program: "shell", project: nil))
            s.splitPane(axis: .vertical, content: .terminal(program: "shell", project: nil))
        }),
    ]
    for (name, size, view, prepare) in shots where only == nil || only!.split(separator: ",").contains(Substring(name)) {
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
            window.alphaValue = 0
            window.ignoresMouseEvents = true
            window.level = NSWindow.Level(rawValue: NSWindow.Level.normal.rawValue - 1)
            window.setFrameOrigin(NSScreen.main?.visibleFrame.origin ?? .zero)
            window.orderBack(nil)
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
