import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

struct CanvasPageLibrary: View {
    let store: WorkbenchStore
    let repo: String
    @State private var pages = CanvasPageSession()
    @Environment(\.dismiss) private var dismiss
    @Environment(\.controlActiveState) private var active

    var body: some View {
        let source = CanvasPageSession.Source(scope: .repo(repo), client: store.activeProfile.isDemo ? nil : store.client)
        Group {
            if pages.open && pages.source == source {
                CanvasPagePane(store: store, pages: pages, hasComposer: false)
            } else {
                VStack(spacing: 0) {
                    HStack {
                        Button { dismiss() } label: {
                            Label("Close", systemImage: "xmark").labelStyle(.iconOnly)
                        }.buttonStyle(.borderless)
                        Text("Library").font(.headline)
                        Text("Pages").foregroundStyle(.secondary)
                        if let list = pages.list { Text(verbatim: list.project.name).lineLimit(1) }
                        Spacer()
                        if pages.source == source, pages.list?.canEdit == true, pages.list?.draftScope != nil, store.pageDrafts != nil {
                            Button("New page") { pages.startPage() }.buttonStyle(.borderless)
                        }
                    }.padding(16).background(.bar)
                    if let list = pages.list, pages.source == source {
                        if !list.invalid.isEmpty {
                            Text("Some pages couldn’t be read.").foregroundStyle(.secondary).padding()
                        }
                        if list.pages.isEmpty {
                            ContentUnavailableView(list.draftScope == nil ? "No pages yet." : "Create your first page in Canvas.", systemImage: "doc")
                        } else {
                            List(list.pages) { page in
                                Button { pages.show(page.slug) } label: {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(verbatim: page.title).font(.headline).lineLimit(2)
                                        if page.status == "archived" { Text("Archived").foregroundStyle(.secondary) }
                                        Text(verbatim: page.preview).foregroundStyle(.secondary).lineLimit(2)
                                    }
                                    .padding(.vertical, 8).frame(maxWidth: .infinity, alignment: .leading)
                                    .contentShape(Rectangle())
                                }.buttonStyle(.plain)
                            }
                        }
                    } else if pages.listFailed || source.client == nil {
                        ContentUnavailableView {
                            Label("Couldn’t open Library", systemImage: "books.vertical")
                        } actions: {
                            Button("Try again") { Task { await pages.refresh() } }
                        }
                    } else {
                        ProgressView("Loading Library").frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            }
        }
        .frame(minWidth: 480, idealWidth: 800, minHeight: 420, idealHeight: 680)
        .task(id: source) { await pages.connect(source) }
        .onChange(of: pages.leftLibrary) { _, left in if left { dismiss() } }
        .onChange(of: active) { _, now in if now == .key { Task { await pages.refresh() } } }
        .onExitCommand { if pages.writing { return }; if pages.open { pages.close() } else { dismiss() } }
    }
}
