import SwiftUI
import ToolrollCore
import ToolrollSharedUI

@MainActor
@Observable
final class QueuedTasks {
    private(set) var rows: [WorkRow] = []
    private(set) var next: String?
    private(set) var loading = true
    private(set) var problem: String?

    func load(from store: WorkbenchStore) async {
        guard let client = store.client else {
            rows = store.queuedRows
            loading = false
            return
        }
        loading = true
        defer { loading = false }
        do {
            let page = try await client.fetchQueuedRows(cursor: next)
            guard store.client === client else { return }
            let known = Set(rows.map(\.id))
            rows += page.rows.filter { !known.contains($0.id) }
            next = page.next
            problem = nil
        } catch {
            guard store.client === client else { return }
            problem = error.localizedDescription
        }
    }
}

struct QueuedTasksSheet: View {
    let store: WorkbenchStore
    @State private var queue = QueuedTasks()

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Queued")
                    .font(DesignTokens.typeTitle2)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                Button("Done") { store.isQueueOpen = false }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(16)
            HairlineDivider()
            if queue.loading && queue.rows.isEmpty {
                ProgressView("Loading queued tasks…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let problem = queue.problem, queue.rows.isEmpty {
                ContentUnavailableView {
                    Label("Couldn’t load queued tasks", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(verbatim: problem)
                } actions: {
                    Button("Try again") { Task { await queue.load(from: store) } }
                        .buttonStyle(.borderedProminent)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if queue.rows.isEmpty {
                ContentUnavailableView {
                    Label("No queued tasks", systemImage: Vocabulary.Symbols.inbox)
                } description: {
                    Text("Tasks waiting for an agent appear here.")
                } actions: {
                    Button("New task") {
                        store.isQueueOpen = false
                        store.isNewTaskSheetOpen = true
                    }
                    .buttonStyle(.borderedProminent)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    ForEach(queue.rows) { row in
                        Button {
                            store.isQueueOpen = false
                            store.open(.task(row.id))
                        } label: {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: row.title).font(DesignTokens.typeBody)
                                Text(verbatim: row.waitsFor?.words ?? row.word)
                                    .font(DesignTokens.typeFootnote)
                                    .foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                    if let problem = queue.problem {
                        Text(verbatim: problem)
                            .font(DesignTokens.typeCallout)
                            .foregroundStyle(ToolrollPalette.danger)
                    }
                    if queue.loading {
                        ProgressView()
                            .controlSize(.small)
                            .accessibilityLabel("Loading more queued tasks")
                            .frame(maxWidth: .infinity)
                    } else if queue.next != nil || queue.problem != nil {
                        Button(queue.problem == nil ? "Show more" : "Try again") {
                            Task { await queue.load(from: store) }
                        }
                    }
                }
                .workspaceList()
            }
        }
        .frame(width: 520, height: 560)
        .workspaceBackground()
        .task { await queue.load(from: store) }
    }
}
