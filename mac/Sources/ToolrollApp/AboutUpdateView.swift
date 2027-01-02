import AppKit
import SwiftUI
import ToolrollCore

struct AboutUpdateView: View {
    var updates = AutoUpdater.shared
    var client: ToolrollClient?
    var reviewService: () -> Void = {}
    @AppStorage("downloadSignedUpdates") private var backgroundDownload = false
    @State private var confirming = false
    @State private var cliInstalled = ToolrollCLIShim.isInstalled()
    @State private var cliStatus: String?

    var body: some View {
        WorkspaceForm {
            Section {
                HStack(spacing: 12) {
                    Image(nsImage: NSApplication.shared.applicationIconImage)
                        .resizable().frame(width: 48, height: 48).accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Toolroll \(updates.installed)").font(.headline).textSelection(.enabled)
                        if let status = updates.status {
                            Text(status).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    Spacer(minLength: 12)
                    action.fixedSize()
                }
                .padding(.vertical, 4)
                if let mismatch = updates.mismatch {
                    Text(mismatch).fixedSize(horizontal: false, vertical: true)
                }
                switch updates.phase {
                case .downloading(let value), .preparing(let value):
                    ProgressView(value: value).progressViewStyle(.linear).accessibilityLabel(updates.status ?? "")
                default: EmptyView()
                }
                if !updates.notes.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(Array(updates.notes.enumerated()), id: \.offset) { _, note in
                            Text(verbatim: note).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
            if let client {
                Section("Toolroll service") {
                    EngineUpdateBannerView(client: client, review: reviewService).id(ObjectIdentifier(client))
                }
            }
            if LocalDaemonBootstrapper.hasBundledDaemon() {
                Section("Command line") {
                    HStack(spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("toolroll CLI")
                            if let cliStatus {
                                Text(cliStatus).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            } else if cliInstalled {
                                Text("Installed at \(ToolrollCLIShim.shimPath())").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        Spacer(minLength: 12)
                        Button(cliInstalled ? "Reinstall CLI" : "Install CLI") {
                            switch ToolrollCLIShim.install() {
                            case .installed(let path, let configured, let shadowedBy):
                                cliInstalled = true
                                if let shadowedBy {
                                    cliStatus = "Installed at \(path), but \(shadowedBy) comes earlier in PATH."
                                } else {
                                    cliStatus = configured ? "Installed at \(path)." : "Installed at \(path). Add ~/.local/bin to PATH."
                                }
                            case .refused(let reason):
                                cliStatus = reason
                            }
                        }
                        .fixedSize()
                    }
                }
            }
            if updates.phase != .off {
                Section {
                    Toggle("Check for updates automatically", isOn: Binding(
                        get: { updates.automatic }, set: { updates.setAutomatic($0) }))
                    if updates.automatic {
                        Toggle("Download Mac app updates in the background", isOn: $backgroundDownload)
                    }
                }
            }
        }
        .confirmationDialog("Restart to update?", isPresented: $confirming) {
            Button("Restart") { updates.restart() }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Text you haven’t sent or saved may be lost.")
        }
    }

    @ViewBuilder private var action: some View {
        switch updates.phase {
        case .idle, .current: Button("Check for Updates") { updates.check() }
        case .checking, .restarting: ProgressView().controlSize(.small)
        case .available: Button("Download") { updates.download() }.buttonStyle(.borderedProminent)
        case .ready: Button("Restart to Update") { confirming = true }.buttonStyle(.borderedProminent)
        case .failed: Button("Try Again") { updates.check() }
        case .off, .downloading, .preparing: EmptyView()
        }
    }
}
