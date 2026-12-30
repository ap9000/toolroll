import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct ComputerUseSettings: View {
    let store: WorkbenchStore
    private var session: ComputerUseSession { store.computerUse }
    private var local: ToolrollClient? { store.isLocalSession ? store.client : nil }
    private var offlineDemo: Bool { store.activeProfile.isDemo && store.client == nil }
    @State private var fixture: NSWindow?

    var body: some View {
        Section("Computer use") {
            if session.development {
                Label(ComputerUseSession.warning, systemImage: "exclamationmark.triangle")
                    .fixedSize(horizontal: false, vertical: true)
            }
            ViewThatFits(in: .horizontal) {
                HStack {
                    state.fixedSize()
                    Spacer(minLength: 12)
                    action.fixedSize()
                }
                VStack(alignment: .leading, spacing: 8) {
                    state
                    action.fixedSize()
                }
            }
            if let detail = session.detail {
                Text(detail).fixedSize(horizontal: false, vertical: true)
            } else if local == nil && !canOpenDemo {
                Text(disconnectedExplanation)
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .task(id: local.map(ObjectIdentifier.init)) {
            if let local { session.inspect(local) }
        }
        .onChange(of: session.inactive) { _, inactive in
            if !inactive, let local { session.inspect(local) }
        }
        .onChange(of: canOpenDemo) { _, allowed in
            if !allowed { fixture?.close(); fixture = nil }
        }
    }

    private var state: some View {
        Label(session.status.rawValue, systemImage: session.status.symbol)
    }

    private var disconnectedExplanation: String {
        if store.activeProfile.isDemo {
            return "Start Toolroll on this Mac to use computer control."
        }
        if store.client == nil {
            return "Connect to Toolroll on this Mac to manage computer use."
        }
        return "Computer use is only available when connected to this Mac."
    }

    private var canOpenDemo: Bool {
        session.development && !session.inactive && (offlineDemo || session.demoAvailable)
    }

    @ViewBuilder private var action: some View {
        if session.busy {
            ProgressView().controlSize(.small).accessibilityLabel("Checking connection")
        } else if canOpenDemo {
            Button("Open demo window") { openFixture() }
        } else if let local, !session.development {
            Button(session.status.action) {
                session.perform(local) {
                    ToolrollWindowCoordinator.shared.showMainWindow()
                    if store.passwordSet == false { store.openSetPassword() }
                    else {
                        store.signInProblem = nil
                        store.isSignInSheetOpen = true
                    }
                }
            }
            .disabled(session.inactive)
        }
    }

    private func openFixture() {
        guard canOpenDemo else { return }
        if let fixture { fixture.makeKeyAndOrderFront(nil); return }
        let content = VStack(alignment: .leading, spacing: 18) {
            Label(ComputerUseSession.warning, systemImage: "exclamationmark.triangle")
            Text("Demo project").font(.title2.bold())
            Label("Draft the welcome page", systemImage: "checkmark.circle")
            Label("Review the mobile layout", systemImage: "circle")
        }
        .padding(24)
        .workspaceBackground()
        let window = NSWindow(contentViewController: NSHostingController(rootView: content))
        window.title = "Toolroll demo"
        window.isReleasedWhenClosed = false
        window.styleMask = [.titled, .closable]
        window.center()
        window.makeKeyAndOrderFront(nil)
        fixture = window
    }
}
