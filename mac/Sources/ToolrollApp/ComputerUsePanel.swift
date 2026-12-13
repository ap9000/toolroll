import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

@MainActor
final class ComputerUsePanel {
    private var panel: NSPanel?

    func update(_ view: ComputerUseView, store: WorkbenchStore) {
        let screen = view.screen
        let size: NSSize
        var floating = true
        var key = false
        switch screen {
        case .hidden:
            panel?.orderOut(nil)
            panel = nil
            return
        case .consent:
            size = NSSize(width: 500, height: 374)
            key = true
        case .picker:
            size = NSSize(width: 500, height: 468)
            key = true
        case .preview:
            size = NSSize(width: 600, height: 448)
            key = true
        case .takeover:
            size = NSSize(width: 396, height: 210)
            floating = false
        default: size = NSSize(width: 396, height: 144)
        }
        // Keep the approved application in front while choosing or handing back.
        let window = panel ?? NSPanel(contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.titled, .nonactivatingPanel], backing: .buffered, defer: false)
        window.title = "Computer use"
        window.level = floating ? .floating : .normal
        window.hidesOnDeactivate = false
        window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        window.isReleasedWhenClosed = false
        let content = ComputerUseSheet(view: view, screen: screen) { [weak store] in
            if let store { PermissionPanel.shared.show(store: store, computerUse: true) }
        }
        let hosting = NSHostingView(rootView: content)
        hosting.sizingOptions = []
        window.contentView = hosting
        let bounds = window.screen?.visibleFrame ?? NSScreen.main?.visibleFrame
        let previous = window.frame.size
        window.setContentSize(size)
        if let bounds {
            var frame = window.frame
            frame.size.width = min(frame.width, bounds.width)
            frame.size.height = min(frame.height, bounds.height)
            if panel == nil || frame.size != previous {
                frame.origin = key ? NSPoint(x: bounds.midX - frame.width / 2, y: bounds.midY - frame.height / 2)
                    : NSPoint(x: bounds.maxX - frame.width - 16, y: bounds.maxY - frame.height - 16)
            }
            window.setFrame(window.constrainFrameRect(frame, to: window.screen), display: true)
        }
        panel = window
        if key { window.makeKeyAndOrderFront(nil) }
        else { window.resignKey(); window.orderFrontRegardless() }
    }
}

struct ComputerUseSheet: View {
    let view: ComputerUseView
    let screen: ComputerUseView.Screen
    let permissions: () -> Void
    @State private var duration = "launch"

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            switch screen {
            case .hidden: EmptyView()
            case .loading:
                ProgressView().controlSize(.small).accessibilityLabel("Waiting for Toolroll")
                Spacer()
                cancel
            case .permissions:
                Text("Allow Screen Recording and Accessibility to choose a window.")
                Spacer()
                HStack {
                    cancel
                    Spacer()
                    Button("Check again") { view.refresh() }
                    Button("Manage Permissions", action: permissions).keyboardShortcut(.defaultAction)
                }
            case let .picker(app, purpose, choices):
                heading("Choose a \(app) window")
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(verbatim: "Agent request — \(purpose)").foregroundStyle(.secondary)
                        if choices.isEmpty {
                            ContentUnavailableView("No windows available", systemImage: "macwindow",
                                description: Text("Open a window in \(app), then refresh."))
                        }
                        ForEach(choices) { item in
                            Button { view.select(item) } label: {
                                HStack(spacing: 12) {
                                    if let data = item.thumbnail, let image = NSImage(data: data) {
                                        Image(nsImage: image).resizable().scaledToFit().frame(width: 100, height: 64)
                                    }
                                    Text(verbatim: item.title).multilineTextAlignment(.leading)
                                    Spacer()
                                    Image(systemName: "chevron.right").foregroundStyle(.secondary)
                                }
                                .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                            }.buttonStyle(.plain)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
                HStack { cancel; Spacer(); Button("Refresh") { view.refresh() } }
            case let .consent(window, sheet):
                heading(sheet.heading)
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(verbatim: "\(window.title) — \(window.app)").font(.headline).lineLimit(2)
                        Text(verbatim: sheet.notice)
                        Text(verbatim: sheet.exposure)
                        Text(verbatim: sheet.allowed).fontWeight(.medium)
                        DisclosureGroup("Details") {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(verbatim: window.title)
                                Text(verbatim: window.bundle)
                                Text("Window \(String(window.id))")
                                Text(verbatim: "Launch \(sheet.launchId)")
                            }.frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                }
                ViewThatFits(in: .horizontal) {
                    HStack { expiry(sheet); Spacer(); approval(sheet) }
                    VStack(alignment: .leading, spacing: 8) { expiry(sheet); approval(sheet) }
                }
            case let .viewing(app):
                Label("Viewing \(app)", systemImage: "eye").font(.headline)
                Spacer()
                HStack { takeover; Spacer(); stop }
            case let .paused(reason, connected):
                Label("Paused", systemImage: "pause.circle").font(.headline)
                Text(reason)
                Spacer(minLength: 0)
                HStack {
                    if connected { Button("Resume") { view.resume() }; takeover }
                    Spacer()
                    stop
                }
            case let .takeover(message):
                heading("You’re in control")
                ScrollView { if let message { Text(verbatim: "Agent request — \(message)") } }
                HStack { stop; Spacer(); Button("Hand back") { view.resume() } }
            case let .preview(data):
                heading("Resume viewing?")
                if let image = NSImage(data: data) {
                    Image(nsImage: image).resizable().scaledToFit().frame(maxWidth: .infinity, maxHeight: .infinity)
                        .accessibilityLabel("Local preview of the selected window")
                    HStack { stop; Spacer(); Button("Continue") { view.handBack() }.keyboardShortcut(.defaultAction) }
                } else {
                    Text("Couldn’t show this window.")
                    stop
                }
            case let .ended(message):
                Text(message).font(.headline)
                Spacer()
                HStack { Spacer(); Button("Done") { view.cancel() }.keyboardShortcut(.cancelAction) }
            }
        }
        .padding(20).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(.regularMaterial)
    }

    private func expiry(_ sheet: ComputerUseConsent) -> some View {
        Picker("Viewing ends", selection: $duration) {
            ForEach(["launch", "15m"], id: \.self) { Text(sheet.durations[$0] ?? "").tag($0) }
        }.labelsHidden().fixedSize()
    }

    private func approval(_ sheet: ComputerUseConsent) -> some View {
        HStack {
            cancel
            Button(sheet.accept) { view.allow(sheet, duration: duration) }.keyboardShortcut(.defaultAction)
        }.fixedSize()
    }

    private func heading(_ text: String) -> some View {
        Text(verbatim: text).font(DesignTokens.typeTitle2).accessibilityAddTraits(.isHeader)
    }

    private var cancel: some View { Button("Cancel") { view.cancel() }.keyboardShortcut(.cancelAction) }
    private var takeover: some View { Button("Take over") { view.takeOver() } }
    private var stop: some View {
        Button("Stop computer use", role: .destructive) { view.stop() }
            .keyboardShortcut(.escape, modifiers: .command).fixedSize()
    }
}
