import SwiftUI
import ToolrollCore

public struct ArchiveView: View {
    @Bindable var store: WorkbenchStore
    @State private var searchText: String = ""

    public init(store: WorkbenchStore) {
        self.store = store
    }

    private var matchingRows: [WorkRow] {
        let needle = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return store.archivedRows }
        return store.archivedRows.filter { row in
            row.title.lowercased().contains(needle)
                || row.id.lowercased().contains(needle)
                || (row.archived?.reason.lowercased().contains(needle) ?? false)
                || (row.archived?.by.lowercased().contains(needle) ?? false)
                || (row.detail?.lowercased().contains(needle) ?? false)
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Text("Archive")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                if !store.archivedRows.isEmpty {
                    Text("\(store.archivedRows.count)")
                        .font(.system(size: 11, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(ToolrollPalette.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(ToolrollPalette.raised, in: Capsule())
                }
                Spacer()
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                    TextField("Search archive…", text: $searchText)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .frame(width: 200)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .strokeBorder(ToolrollPalette.line, lineWidth: 1)
                )
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 14)

            HairlineDivider()

            if matchingRows.isEmpty {
                VStack(spacing: 8) {
                    Spacer()
                    Image(systemName: "archivebox")
                        .font(.system(size: 24))
                        .foregroundStyle(ToolrollPalette.muted)
                    Text(searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Archive is empty." : "No matching archived tasks.")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(ToolrollPalette.ink)
                    Text("Put-away tasks you're done with live here. Tasks you still want tracked belong on the Roadmap.")
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.muted)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 360)
                    Spacer()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(24)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        ForEach(matchingRows) { row in
                            archiveRow(row)
                            HairlineDivider()
                                .padding(.horizontal, 20)
                        }
                    }
                    .padding(.vertical, 6)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollPalette.ground)
    }

    private func archiveRow(_ row: WorkRow) -> some View {
        HStack(alignment: .center, spacing: 12) {
            Button {
                store.workspaceMode = .workbench
                Task { await store.selectTask(row.id) }
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text(row.title)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(1)
                    if let reason = row.archived?.reason ?? row.detail, !reason.isEmpty {
                        Text(reason)
                            .font(.system(size: 11.5))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(2)
                    }
                    Text(metaLine(for: row))
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted.opacity(0.85))
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button("Restore") {
                Task { await store.restoreTask(taskId: row.id) }
            }
            .buttonStyle(.bordered)
            .controlSize(.small)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 10)
    }

    private func metaLine(for row: WorkRow) -> String {
        var parts: [String] = []
        if let project = row.project, !project.isEmpty {
            parts.append(project)
        }
        if let meta = row.archived {
            parts.append(meta.byKind == "tidy" ? "Archived by tidy" : "Archived by \(meta.by)")
        }
        if !row.age.isEmpty {
            parts.append(row.age)
        }
        return parts.joined(separator: " · ")
    }
}
