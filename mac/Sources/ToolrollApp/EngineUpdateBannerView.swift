import SwiftUI
import ToolrollCore

struct EngineUpdateBannerView: View {
    let client: ToolrollClient
    let review: () -> Void
    @State private var status: ServiceUpdate?
    @State private var problem: String?
    @State private var local = false
    @State private var checking = false
    @State private var request = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let problem {
                Text(problem).foregroundStyle(.secondary)
            } else if let status {
                Text(status.primary)
                if !status.secondary.isEmpty {
                    Text(status.secondary).foregroundStyle(.secondary)
                }
            } else {
                ProgressView("Checking service status…").controlSize(.small)
            }
            HStack {
                if local && status != nil {
                    Button("Review update", action: review)
                }
                Button(local ? "Check for updates" : "Refresh") { request += 1 }
                    .disabled(checking)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .task(id: request) {
            local = await client.transport.isLocalSession
            var check = request > 0 && local
            repeat {
                checking = true
                do {
                    let next = try await client.serviceUpdate(check: check)
                    guard !Task.isCancelled else { return }
                    status = next
                    problem = nil
                } catch {
                    guard !Task.isCancelled else { return }
                    problem = "Couldn’t read the service update. Try again."
                    status = nil
                }
                check = false
                checking = false
                let active = ["scheduled", "downloading", "waiting-for-idle", "restarting"].contains(status?.state ?? "")
                do { try await Task.sleep(for: .seconds(active ? 2 : 30)) } catch { return }
            } while !Task.isCancelled
        }
    }
}
