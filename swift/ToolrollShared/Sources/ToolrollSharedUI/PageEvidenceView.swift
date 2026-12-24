import SwiftUI
import ToolrollShared

/// Shown above the existing document. Refresh on return from the browser or the background.
public struct PageEvidenceView: View {
    let index: Int
    let read: @MainActor (String) async throws -> PageEvidenceReply
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @Environment(\.openURL) private var openURL
    @State private var request = Request()
    @State private var scope: String?
    @State private var item: PageEvidence?
    @State private var failed = false

    private struct Request: Equatable {
        let id = UUID()
        var part = 0
        var open: URL?
    }

    public init(index: Int, read: @escaping @MainActor (String) async throws -> PageEvidenceReply) {
        self.index = index
        self.read = read
    }

    public var body: some View {
        VStack(spacing: 0) {
            #if os(macOS)
            HStack {
                Button("Back to page") { dismiss() }.keyboardShortcut(.cancelAction)
                Spacer()
                Text("Evidence").font(.headline)
            }.frame(minHeight: 44).padding(.horizontal)
            #endif
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if phase == .active, let item {
                        Text(verbatim: item.title).font(.title2)
                        Text(verbatim: item.text).font(.body.monospaced()).textSelection(.enabled)
                        if item.shortened == true {
                            Text("Only part of this item is available.").foregroundStyle(.secondary)
                        }
                        if let url = item.pullRequest {
                            Button("Open on GitHub") { start(0, open: url) }.frame(minHeight: 44)
                        }
                        if let count = item.parts, count > 1 {
                            Text("Part \(request.part + 1) of \(count)")
                            if request.part > 0 {
                                Button("Previous part") { start(request.part - 1) }.frame(minHeight: 44)
                            }
                            if request.part + 1 < count {
                                Button("Next part") { start(request.part + 1) }.frame(minHeight: 44)
                            }
                        }
                    } else if failed {
                        Text("This item is unavailable.")
                        Button("Try again") { start(request.part) }.frame(minHeight: 44)
                    } else {
                        ProgressView("Opening…")
                    }
                }
                .frame(maxWidth: 680, alignment: .leading).padding()
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .id(request.id)
        }
        #if os(macOS)
        .frame(minWidth: 440, idealWidth: 620, minHeight: 360, idealHeight: 580)
        #else
        .navigationTitle("Evidence")
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .onChange(of: phase) { start(request.part) }
        .task(id: request) { await load(request) }
    }

    private func start(_ part: Int, open: URL? = nil) {
        failed = false
        item = nil
        request = Request(part: part, open: open)
    }

    private func load(_ current: Request) async {
        func active() -> Bool { phase == .active && current == request && !Task.isCancelled }
        guard active() else { return }
        do {
            let support = try await read("capabilities")
            guard active(), let key = support.scope, key.wholeMatch(of: /[a-f0-9]{64}/) != nil,
                  scope == nil || scope == key else { throw CancellationError() }
            scope = key
            let reply = try await read("\(key).\(index):\(current.part)")
            guard active(), let values = reply.items, values.count == 1, let evidence = values[0] else {
                throw CancellationError()
            }
            if let url = current.open {
                guard evidence.pullRequest == url else { throw CancellationError() }
                openURL(url)
            }
            item = evidence
        } catch {
            if active() { item = nil; failed = true }
        }
    }
}
