import SwiftUI
import ToolrollCore
import ToolrollSharedUI

/// Every queued task, where a long "Up first" list ends ("5 more in Queued").
struct QueuedTasksSheet: View {
    let store: WorkbenchStore
    @State private var rows: [WorkRow] = []
    @State private var next: String?
    @State private var loading = true
    @State private var problem: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text("Queued").font(.headline).accessibilityAddTraits(.isHeader)
                Spacer()
                Button("Done") { store.isQueueOpen = false }.keyboardShortcut(.cancelAction)
            }
            .padding(16)
            List {
                ForEach(rows) { row in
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
                if let problem { Text(verbatim: problem).foregroundStyle(.secondary) }
                if loading {
                    ProgressView().controlSize(.small).frame(maxWidth: .infinity)
                } else if next != nil || problem != nil {
                    Button(problem == nil ? "Show more" : "Try again") { Task { await load() } }
                }
            }
        }
        .frame(width: 520, height: 560)
        .task { await load() }
    }

    private func load() async {
        guard let client = store.client else {
            rows = store.queuedRows
            loading = false
            return
        }
        loading = true
        defer { loading = false }
        do {
            let page = try await client.fetchQueuedRows(cursor: next)
            let known = Set(rows.map(\.id))
            rows += page.rows.filter { !known.contains($0.id) }
            next = page.next
            problem = nil
        } catch { problem = error.localizedDescription }
    }
}
