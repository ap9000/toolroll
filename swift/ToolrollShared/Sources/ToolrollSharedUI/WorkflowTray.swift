import SwiftUI
import ToolrollShared

/// The kinds of block, under the headings the engine gives them. One it has no heading for is under the last.
struct WorkflowTrayGroup: Identifiable {
    let id, label: String
    let kinds: [WorkflowEdit.Kind]

    static func all(_ edit: WorkflowEdit, matching search: String, where fits: (WorkflowEdit.Kind) -> Bool = { _ in true }) -> [Self] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let headings = edit.blockGroups ?? edit.groups ?? []
        let plain = edit.blockGroups != nil
        func heading(_ kind: WorkflowEdit.Kind) -> String? {
            let id = plain ? kind.block?.group : kind.group
            return headings.contains { $0.id == id } ? id : headings.last?.id
        }
        return (headings.isEmpty ? [(id: "all", label: "Blocks")] : headings.map { (id: $0.id, label: $0.label) }).compactMap { group in
            let kinds = edit.kinds.filter { kind in
                (headings.isEmpty || heading(kind) == group.id) && (plain || kind.kind != "done") && fits(kind)
                    && (query.isEmpty || [group.label, kind.name, kind.label, kind.about, kind.needs ?? ""].contains { $0.localizedCaseInsensitiveContains(query) })
            }
            return kinds.isEmpty ? nil : Self(id: group.id, label: group.label, kinds: kinds)
        }
    }
}

struct WorkflowTrayHeading: View {
    let label: String
    var body: some View {
        Text(verbatim: label).font(DesignTokens.typeHeadline).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity, alignment: .leading).accessibilityAddTraits(.isHeader)
    }
}

#if os(macOS)
/// The blocks to drag into place. A click, or Return in the search, adds one after the selected block.
struct WorkflowTray: View {
    let edit: WorkflowEdit
    let add: (WorkflowEdit.Kind) -> Void
    @State private var search = ""
    @State private var picked: String?
    @FocusState private var searching: Bool
    @Environment(\.toolrollThemeColors) private var colors

    var body: some View {
        let groups = WorkflowTrayGroup.all(edit, matching: search)
        let kinds = groups.flatMap(\.kinds)
        VStack(spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
                TextField("Find a block", text: $search).textFieldStyle(.plain).focused($searching)
                    .accessibilityIdentifier("workflow.search")
                    .onSubmit { if let kind = kinds.first(where: { $0.kind == picked }) ?? (search.isEmpty ? nil : kinds.first) { add(kind) } }
                    .onKeyPress(.downArrow) { pick(1, kinds) }
                    .onKeyPress(.upArrow) { pick(-1, kinds) }
                    .onKeyPress(.escape) {
                        guard !search.isEmpty else { return .ignored }
                        search = ""
                        return .handled
                    }
            }
            .padding(.horizontal, 8).frame(height: 32)
            .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd))
            .padding(.horizontal, 12)
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(spacing: 4) {
                        ForEach(groups) { group in
                            WorkflowTrayHeading(label: group.label).padding(.top, group.id == groups.first?.id ? 0 : 12)
                            ForEach(group.kinds, id: \.kind) { kind in
                                row(kind).id(kind.kind)
                            }
                        }
                        if groups.isEmpty { Text("No matching blocks.").foregroundStyle(.secondary).padding(.top, 24) }
                    }
                    .padding(.horizontal, 12).padding(.bottom, 12)
                }
                .onChange(of: picked) { _, kind in if let kind { proxy.scrollTo(kind) } }
            }
        }
        .padding(.top, 16)
        .onChange(of: search) { picked = search.isEmpty ? nil : WorkflowTrayGroup.all(edit, matching: search).first?.kinds.first?.kind }
        .onChange(of: searching) { if !searching { picked = nil } }
    }

    private func pick(_ step: Int, _ kinds: [WorkflowEdit.Kind]) -> KeyPress.Result {
        guard !kinds.isEmpty else { return .ignored }
        let index = kinds.firstIndex { $0.kind == picked } ?? (step > 0 ? -1 : kinds.count)
        picked = kinds[min(max(index + step, 0), kinds.count - 1)].kind
        return .handled
    }

    @ViewBuilder private func row(_ kind: WorkflowEdit.Kind) -> some View {
        let row = HStack(spacing: 8) {
            WorkflowTile(kind, side: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: kind.name).foregroundStyle(.primary)
                if let needs = kind.needs, !needs.isEmpty {
                    Text(verbatim: needs).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .frame(minHeight: 34)
        .background(picked == kind.kind ? AnyShapeStyle(colors.tint.opacity(0.16)) : AnyShapeStyle(colors.surfaceField),
                    in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
        .contentShape(Rectangle())
        .onTapGesture { add(kind) }
        .help(kind.block?.does ?? kind.about)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { add(kind) }
        .accessibilityIdentifier("workflow.kind." + kind.kind)
        // Finishing always goes at the end, so there is no place to drag it to.
        if kind.kind == "done" { row } else { row.draggable(WorkflowDrag.kind(kind.kind)) { WorkflowTile(kind, side: 32) } }
    }
}
#endif
