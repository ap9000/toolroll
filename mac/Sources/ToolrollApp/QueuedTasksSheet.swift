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
                Text("Queued").font(.headline).accessibilityAddTraits(.isHeader)
                Spacer()
                Button("Done") { store.isQueueOpen = false }.keyboardShortcut(.cancelAction)
            }
            .padding(16)
            List {
                ForEach(queue.rows) { row in
                    Button {
                        store.isQueueOpen = false
                        store.open(.task(row.id))
                    } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: row.title).font(.body)
                            Text(verbatim: row.waitsFor?.words ?? row.word).font(.footnote).foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                if let problem = queue.problem { Text(verbatim: problem).foregroundStyle(.secondary) }
                if queue.loading {
                    ProgressView().controlSize(.small).frame(maxWidth: .infinity)
                } else if queue.next != nil || queue.problem != nil {
                    Button(queue.problem == nil ? "Show more" : "Try again") { Task { await queue.load(from: store) } }
                }
            }
        }
        .frame(width: 520, height: 560)
        .task { await queue.load(from: store) }
    }
}
