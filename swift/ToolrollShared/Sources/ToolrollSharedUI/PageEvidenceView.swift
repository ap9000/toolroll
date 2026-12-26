import SwiftUI
import ToolrollShared

/// Shown above the existing document. Refresh on return from the browser or the background.
public struct PageEvidenceView: View {
    let index: Int
    let openTask: @MainActor (String) -> Void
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

    public init(index: Int, openTask: @escaping @MainActor (String) -> Void,
                read: @escaping @MainActor (String) async throws -> PageEvidenceReply) {
        self.index = index
        self.openTask = openTask
        self.read = read
    }

    public var body: some View {
        VStack(spacing: 0) {
            #if os(macOS)
            HStack {
                Button("Back to page") { dismiss() }.keyboardShortcut(.cancelAction)
                    .frame(minHeight: 44)
                Spacer()
                Text("Evidence").font(.headline)
            }.padding(.horizontal)
            #endif
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if phase == .active, let item {
                        Text(verbatim: item.title).font(.title2)
                        content(item)
                        if item.shortened == true {
                            Text("Only part of this item is available.").foregroundStyle(.secondary)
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
                        if let commit = item.commit {
                            DisclosureGroup("Details") {
                                HStack {
                                    Text("Commit")
                                    Text(verbatim: String(commit.prefix(7))).font(.callout.monospaced()).textSelection(.enabled)
                                }.frame(maxWidth: .infinity, alignment: .leading)
                            }.frame(minHeight: 44)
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

    @ViewBuilder private func content(_ item: PageEvidence) -> some View {
        switch item.kind {
        case .run:
            if let status = item.status { Text(verbatim: status) }
            if let time = item.finishedAt, let seconds = item.durationSeconds {
                let date = Date(timeIntervalSince1970: time / 1_000)
                let local = date.formatted(.dateTime.month(.abbreviated).day().hour().minute())
                let duration = seconds < 60 ? "\(seconds) sec" : "\((seconds + 30) / 60) min"
                Text(verbatim: local + " · " + duration).foregroundStyle(.secondary)
            }
            if let task = item.task {
                Button("Open task") { openTask(task) }.frame(minHeight: 44)
            }
        case .check:
            if let command = item.command {
                Text(verbatim: command).font(.callout.monospaced()).textSelection(.enabled)
            }
            if let code = item.exitCode, code != 0 { Text("Exit code \(code)") }
            if let status = item.status { Text(verbatim: status) }
        case .pr:
            if let status = item.status { Text(verbatim: status) }
            if let url = item.pullRequest {
                Button("Open on GitHub") { start(0, open: url) }.frame(minHeight: 44)
            }
        case .file:
            if let lines = item.lines, !lines.isEmpty {
                LazyVStack(alignment: .leading, spacing: 0) {
                    ForEach(lines.indices, id: \.self) { index in
                        let row = lines[index]
                        if row.kind == .fold {
                            Text(verbatim: row.text).font(.callout.monospaced()).foregroundStyle(.secondary).padding(.vertical, 8)
                        } else {
                            let added = row.kind == .added, removed = row.kind == .removed
                            Text(verbatim: (added ? "+ " : removed ? "− " : "  ") + row.text)
                                .font(.callout.monospaced())
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(added ? DesignTokens.diffAddedFill : removed ? DesignTokens.diffRemovedFill : Color.clear)
                                .accessibilityLabel(Text(verbatim: (added ? "Added " : removed ? "Removed " : "") + row.text))
                        }
                    }
                }.textSelection(.enabled)
            } else {
                Text("No line changes to show.")
            }
        }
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
