import SwiftUI
import ToolrollShared

/// The original reader stays mounted under this view: a sheet on Mac, the next screen on iPhone. Restore opens the regular editor with a local draft.
public struct CanvasPageHistoryView<Changes: View>: View {
    let detail: CanvasPageDetail
    let read: @MainActor (String) async throws -> CanvasPageHistory
    let restore: (@MainActor (CanvasPageHistory, String) throws -> Void)?
    let changes: (CanvasPageDetail) -> Changes
    @Environment(\.dismiss) private var dismiss
    @State private var entries: [CanvasPageHistory.Version] = []
    @State private var next: String?
    @State private var limited = false
    @State private var from = ""
    @State private var to = ""
    @State private var comparison: CanvasPageDetail?
    @State private var problem: String?
    @State private var busy = true
    @State private var request = Request(cursor: "list")

    struct Request: Equatable {
        let id = UUID()
        let cursor: String?
        var restoring = false
    }

    public init(detail: CanvasPageDetail, read: @escaping @MainActor (String) async throws -> CanvasPageHistory,
                restore: (@MainActor (CanvasPageHistory, String) throws -> Void)? = nil,
                @ViewBuilder changes: @escaping (CanvasPageDetail) -> Changes) {
        self.detail = detail
        self.read = read
        self.restore = restore
        self.changes = changes
    }

    public var body: some View {
        VStack(spacing: 0) {
            #if os(macOS)
            HStack {
                Button("Back to page") { dismiss() }.keyboardShortcut(.cancelAction)
                    .frame(minHeight: 44)
                Spacer()
                Text("History").font(.headline)
            }.padding(.horizontal)
            #endif
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if !from.isEmpty {
                        picker(first: true)
                        picker(first: false)
                        DisclosureGroup("Details") {
                            ForEach(entries.filter { $0.ref == from || $0.ref == to }) { item in
                                VStack(alignment: .leading) {
                                    Text(verbatim: item.author + " · " + item.committedAt)
                                    Text(verbatim: item.commit).font(.callout.monospaced()).textSelection(.enabled)
                                }.frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }.frame(minHeight: 44)
                    }
                    if busy { ProgressView("Reading history…") }
                    else if let problem { failure(problem) }
                    else if from.isEmpty {
                        Text(next != nil || limited ? "No Page versions found so far." : "No earlier version of this Page.")
                    }
                    if let next {
                        Button("Look further back") { start(next) }.disabled(busy).frame(minHeight: 44)
                    }
                    if limited { Text("History stops at 1,000 commits.").foregroundStyle(.secondary) }
                    if let comparison {
                        if restore != nil, to.isEmpty, comparison.base?.body != detail.fullText {
                            Button { start(nil, restoring: true) } label: {
                                Text("Restore as draft").frame(minHeight: 44)
                            }
                        }
                        changes(comparison).id(request.id)
                    }
                }
                .frame(maxWidth: 680, alignment: .leading).padding()
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        #if os(macOS)
        .frame(minWidth: 440, idealWidth: 620, minHeight: 360, idealHeight: 580)
        #else
        .navigationTitle("History")
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .task(id: request) { await load(request) }
    }

    private func picker(first: Bool) -> some View {
        let label = first ? "From version" : "Compare with"
        let chosen = first ? from : to
        let value = entries.first { $0.ref == chosen }?.label ?? "Current file"
        let selection = Binding(get: { first ? from : to }, set: { ref in
            if first {
                from = ref
                if ref == to || ref.isEmpty { to = "" }
            } else { to = ref }
            start(nil)
        })
        return VStack(alignment: .leading, spacing: 0) {
            Text(label).font(.callout).foregroundStyle(.secondary).accessibilityHidden(true)
            Menu {
                Picker(label, selection: selection) {
                    if !first { Text("Current file").tag("") }
                    ForEach(entries) { item in
                        Text(verbatim: item.label).tag(item.ref).disabled(item.deleted || (!first && item.ref == from))
                    }
                }.labelsHidden().pickerStyle(.inline)
            } label: {
                HStack(spacing: 6) {
                    Text(verbatim: value)
                    #if os(iOS)
                    Image(systemName: "chevron.up.chevron.down").imageScale(.small)
                    #endif
                }.frame(minHeight: 44).contentShape(Rectangle())
            }
            .accessibilityLabel(Text(label)).accessibilityValue(Text(verbatim: value))
        }
    }

    @ViewBuilder private func failure(_ code: String) -> some View {
        switch code {
        case "draft": Text("You have an unsaved draft. Go back and open Edit to finish it first.")
        case "storage":
            Text("Couldn’t keep a draft on this device.")
            Button("Try again") { start(nil) }.frame(minHeight: 44)
        case "no-git": Text("This project doesn’t use Git.")
        case "unborn": Text("This project has no commits yet.")
        case "invalid": Text("This version isn’t a readable Page.")
        case "oversized": Text("This version is too large to compare.")
        case "unsupported": Text("Update Toolroll to read Page history.")
        default:
            Text(code == "moved" ? "The latest commit changed." : code == "expired" ? "History expired." : "Couldn’t read history.")
            Button("Try again") { start(from.isEmpty ? "list" : nil) }.frame(minHeight: 44)
        }
    }

    private func start(_ cursor: String?, restoring: Bool = false) {
        busy = true
        problem = nil
        comparison = nil
        request = Request(cursor: cursor, restoring: restoring)
    }

    private func load(_ current: Request) async {
        let left = from, right = to
        func active() -> Bool { current == request && !Task.isCancelled }
        defer { if active() { busy = false } }
        do {
            if let cursor = current.cursor {
                let result = try await read(cursor)
                guard active() else { return }
                guard result.state == "list", let rows = result.entries, rows.count <= 20,
                      entries.count + rows.count <= 1_000 else { throw CanvasPageHistory.Failure(result.state) }
                entries += rows
                next = result.next
                limited = result.limited == true
                if left.isEmpty, let first = rows.first(where: { !$0.deleted }) {
                    from = first.ref
                    start(nil)
                    return
                }
            }
            guard !left.isEmpty else { return }
            let version = try await read(left)
            guard active() else { return }
            if current.restoring, right.isEmpty, let restore {
                try restore(version, left)
                return
            }
            let old = try version.document(for: left)
            var value = detail
            if !right.isEmpty {
                let target = try await read(right).document(for: right)
                guard active() else { return }
                value.page.frontmatter.title = target.title
                value.page.body = target.body
            }
            value.base = CanvasPageBase(state: "edit", body: old.title + "\n" + old.body)
            comparison = value
        } catch {
            guard active() else { return }
            let code = (error as? CanvasPageHistory.Failure)?.code ?? "unreadable"
            if !["oversized", "invalid", "draft", "storage"].contains(code) {
                entries = []
                from = ""
                to = ""
                next = nil
                limited = false
            }
            problem = code
        }
    }
}
