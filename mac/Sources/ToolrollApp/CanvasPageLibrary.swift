import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

struct CanvasPageLibrary: View {
    let store: WorkbenchStore
    let repo: String?
    @State private var personal = false
    @State private var pages = CanvasPageSession()
    @Environment(\.dismiss) private var dismiss
    @Environment(\.controlActiveState) private var active

    var body: some View {
        let scope: CanvasPageScope = personal ? .project("personal") : (repo.map(CanvasPageScope.repo) ?? .project("personal"))
        let source = CanvasPageSession.Source(scope: scope, client: store.activeProfile.isDemo ? nil : store.client)
        Group {
            if pages.open && pages.source == source {
                CanvasPagePane(store: store, pages: pages, hasComposer: false)
            } else {
                VStack(spacing: 0) {
                    HStack(spacing: 10) {
                        Button { dismiss() } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.muted)
                                .frame(width: 26, height: 26)
                                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                                .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
                        }
                        .buttonStyle(.plain)
                        .help("Close (Esc)")
                        .accessibilityLabel("Close")

                        Text("Library")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.ink)

                        if store.isLocalSession, repo != nil {
                            Picker("Pages", selection: $personal) {
                                Text("Project").tag(false)
                                Text("Personal").tag(true)
                            }
                            .pickerStyle(.segmented)
                            .labelsHidden()
                            .fixedSize()
                        } else if let list = pages.list {
                            Text(verbatim: list.project.name)
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(ToolrollPalette.muted)
                                .lineLimit(1)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(ToolrollPalette.raised, in: Capsule())
                        }

                        Spacer(minLength: 8)

                        if pages.source == source,
                           let list = pages.list,
                           !list.pages.isEmpty,
                           list.canEdit,
                           list.draftScope != nil,
                           store.pageDrafts != nil {
                            Button {
                                pages.startPage()
                            } label: {
                                Label("New page", systemImage: "plus")
                                    .font(.system(size: 12, weight: .medium))
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    .background(ToolrollPalette.paper)

                    HairlineDivider()

                    if let list = pages.list, pages.source == source {
                        if !list.invalid.isEmpty {
                            HStack(spacing: 6) {
                                Image(systemName: "exclamationmark.triangle")
                                    .font(.system(size: 11))
                                Text("Some pages couldn’t be read.")
                                    .font(.system(size: 12))
                                Spacer()
                            }
                            .foregroundStyle(ToolrollPalette.muted)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 8)
                            .background(ToolrollPalette.raised.opacity(0.6))
                            HairlineDivider()
                        }

                        if list.pages.isEmpty {
                            VStack(spacing: 10) {
                                Image(systemName: "doc.text")
                                    .font(.system(size: 24, weight: .light))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .frame(width: 48, height: 48)
                                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
                                Text("No pages yet")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(ToolrollPalette.ink)
                                Text(list.draftScope == nil
                                     ? "Saved pages for \(list.project.name) appear here."
                                     : "Create a page in Canvas to keep notes, specs, and screens here.")
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .multilineTextAlignment(.center)
                                    .frame(maxWidth: 320)
                                if list.canEdit, list.draftScope != nil, store.pageDrafts != nil {
                                    Button {
                                        pages.startPage()
                                    } label: {
                                        Label("New page", systemImage: "plus")
                                            .font(.system(size: 12, weight: .medium))
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .controlSize(.small)
                                    .padding(.top, 4)
                                }
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .padding(24)
                        } else {
                            ScrollView {
                                LazyVStack(spacing: 8) {
                                    ForEach(list.pages) { page in
                                        Button {
                                            pages.show(page.slug)
                                        } label: {
                                            VStack(alignment: .leading, spacing: 4) {
                                                HStack(spacing: 8) {
                                                    Image(systemName: "doc.richtext")
                                                        .font(.system(size: 12, weight: .medium))
                                                        .foregroundStyle(ToolrollPalette.tint)
                                                    Text(verbatim: page.title)
                                                        .font(.system(size: 13.5, weight: .semibold))
                                                        .foregroundStyle(ToolrollPalette.ink)
                                                        .lineLimit(1)
                                                    Spacer(minLength: 8)
                                                    if page.status == "archived" {
                                                        Text("Archived")
                                                            .font(.system(size: 10.5, weight: .medium))
                                                            .foregroundStyle(ToolrollPalette.muted)
                                                            .padding(.horizontal, 6)
                                                            .padding(.vertical, 2)
                                                            .background(ToolrollPalette.raised, in: Capsule())
                                                    }
                                                }
                                                if !page.preview.isEmpty {
                                                    Text(verbatim: page.preview)
                                                        .font(.system(size: 12))
                                                        .foregroundStyle(ToolrollPalette.muted)
                                                        .lineLimit(2)
                                                        .multilineTextAlignment(.leading)
                                                }
                                            }
                                            .padding(.horizontal, 14)
                                            .padding(.vertical, 12)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
                                            .overlay(
                                                RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous)
                                                    .strokeBorder(ToolrollPalette.line, lineWidth: 1)
                                            )
                                            .toolrollHoverSurface(cornerRadius: DesignTokens.Radius.card)
                                            .contentShape(RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
                                        }
                                        .buttonStyle(.plain)
                                    }
                                }
                                .padding(16)
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                        }
                    } else if pages.listFailed || source.client == nil {
                        VStack(spacing: 10) {
                            Image(systemName: "books.vertical")
                                .font(.system(size: 24, weight: .light))
                                .foregroundStyle(ToolrollPalette.muted)
                            Text("Couldn’t open Library")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.ink)
                            Button("Try again") { Task { await pages.refresh() } }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        ProgressView("Loading Library")
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                .background(ToolrollPalette.ground)
            }
        }
        .frame(minWidth: 480, idealWidth: 800, minHeight: 420, idealHeight: 680)
        .task(id: source) { await pages.connect(source) }
        .onChange(of: pages.leftLibrary) { _, left in if left { dismiss() } }
        .onChange(of: active) { _, now in if now == .key { Task { await pages.refresh() } } }
        .onExitCommand { if pages.writing { return }; if pages.open { pages.close() } else { dismiss() } }
    }
}
