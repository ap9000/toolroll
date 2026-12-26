import SwiftUI
import ToolrollShared

struct WorkflowStepIcon: View {
    let symbol: String
    @ScaledMetric(relativeTo: .body) private var column = 24.0

    private var known: Bool {
        #if os(macOS)
        NSImage(systemSymbolName: symbol, accessibilityDescription: nil) != nil
        #else
        UIImage(systemName: symbol) != nil
        #endif
    }

    var body: some View {
        Image(systemName: known ? symbol : "list.bullet").frame(width: column).accessibilityHidden(true)
    }
}

struct WorkflowStepLabel<Detail: View>: View {
    let symbol: String
    let title: String
    let about: String
    @ViewBuilder let detail: () -> Detail
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            WorkflowStepIcon(symbol: symbol).foregroundStyle(.primary)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: title).font(DesignTokens.typeHeadline).foregroundStyle(.primary)
                    .fixedSize(horizontal: false, vertical: true)
                if !about.isEmpty {
                    Text(verbatim: about).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                        .lineLimit(size.isAccessibilitySize ? 3 : 1)
                }
                detail().font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        #if os(macOS)
        .padding(.vertical, 4)
        #endif
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

public struct WorkflowStepLibrary: View {
    private struct SectionRows: Identifiable {
        let id: String
        let label: String?
        let entries: [WorkflowEdit.Kind]
    }

    private let source: WorkflowEdit
    private let spots: [WorkflowEdit.Spot]
    private let choose: (WorkflowEdit.Kind, WorkflowEdit.Spot?) -> Void
    private let close: () -> Void
    @State private var search = ""
    @State private var selected: String?
    @State private var spot: WorkflowEdit.Spot?
    @FocusState private var searching: Bool
    @Environment(\.toolrollThemeColors) private var colors

    public init(source: WorkflowEdit, spots: [WorkflowEdit.Spot] = [], spot: WorkflowEdit.Spot? = nil, close: @escaping () -> Void,
                choose: @escaping (WorkflowEdit.Kind, WorkflowEdit.Spot?) -> Void) {
        self.source = source
        self.spots = spots
        _spot = State(initialValue: spot)
        self.choose = choose
        self.close = close
    }

    private var sections: [SectionRows] {
        var result: [SectionRows] = []
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        func append(_ id: String, _ label: String?, _ entries: [WorkflowEdit.Kind]) {
            let matches = entries.filter { item in
                query.isEmpty || [label ?? "", item.label, item.about, item.needs ?? ""]
                    .contains { $0.localizedCaseInsensitiveContains(query) }
            }
            if !matches.isEmpty { result.append(.init(id: id, label: label, entries: matches)) }
        }
        var remaining = source.kinds.filter { $0.kind != "done" }
        for group in source.groups ?? [] {
            append("group." + group.id, group.label, remaining.filter { $0.group == group.id })
            remaining.removeAll { $0.group == group.id }
        }
        append("other", nil, remaining)
        return result
    }

    public var body: some View {
        library
        #if os(macOS)
        .frame(width: 380, height: 480, alignment: .top)
        #else
        .presentationDetents([.large])
        #endif
    }

    private var library: some View {
        let groups = sections
        #if os(macOS)
        let entries = groups.flatMap(\.entries)
        return VStack(spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
                TextField("Search steps", text: $search)
                    .textFieldStyle(.plain).focused($searching)
                    .accessibilityIdentifier("workflow.search")
                    .onSubmit {
                        if let item = entries.first(where: { $0.kind == selected }) ?? entries.first { pick(item) }
                    }
                    .onKeyPress(.downArrow) { move(1, in: entries) }
                    .onKeyPress(.upArrow) { move(-1, in: entries) }
            }
            .padding(.horizontal, 8).frame(height: 32)
            .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 8))
            .padding([.horizontal, .top], 16)
            place.padding(.horizontal, 16)
            ScrollViewReader { proxy in
                List(selection: $selected) { results(groups) }
                    .listStyle(.inset)
                    .scrollContentBackground(.hidden)
                    .overlay { if groups.isEmpty { none } }
                    .onChange(of: selected) { _, id in
                        if let id { proxy.scrollTo(id) }
                    }
            }
        }
        .onAppear {
            searching = true
            if selected == nil { selected = entries.first?.kind }
        }
        .onChange(of: search) { selected = entries.first?.kind }
        .onExitCommand(perform: close)
        #else
        return NavigationStack {
            List {
                if spots.count > 1, search.isEmpty { Section { place } }
                results(groups)
            }
            .phoneWorkflowGroups(colors)
            .overlay { if groups.isEmpty { none } }
            .navigationTitle("Steps")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search steps")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: close) } }
        }
        #endif
    }

    private var none: some View {
        Text(search.isEmpty ? "No steps available." : "No matching steps.").foregroundStyle(.secondary)
    }

    #if os(macOS)
    private func move(_ direction: Int, in entries: [WorkflowEdit.Kind]) -> KeyPress.Result {
        guard !entries.isEmpty else { return .ignored }
        let index = entries.firstIndex { $0.kind == selected } ?? (direction > 0 ? -1 : entries.count)
        selected = entries[min(max(index + direction, 0), entries.count - 1)].kind
        return .handled
    }
    #endif

    @ViewBuilder private var place: some View {
        if spots.count > 1 {
            WorkflowLine(label: "Where") {
                Picker("Where", selection: $spot) {
                    ForEach(spots) { Text(verbatim: $0.label).tag(Optional($0)) }
                }.pickerStyle(.menu)
            }
        }
    }

    private func results(_ groups: [SectionRows]) -> some View {
        ForEach(groups) { group in
            #if os(macOS)
            Group {
                if let label = group.label {
                    heading(label).padding(.top, group.id == groups.first?.id ? 0 : 12).selectionDisabled()
                }
                rows(group.entries)
            }.listRowSeparator(.hidden)
            #else
            Section { rows(group.entries) } header: {
                if let label = group.label { heading(label) }
            }
            #endif
        }
    }

    private func heading(_ label: String) -> some View {
        Text(verbatim: label).font(DesignTokens.typeHeadline).foregroundStyle(DesignTokens.textPrimary).textCase(nil)
            .accessibilityAddTraits(.isHeader)
    }

    private func rows(_ entries: [WorkflowEdit.Kind]) -> some View {
        ForEach(entries, id: \.kind) { item in
            Button { pick(item) } label: {
                WorkflowStepLabel(symbol: item.symbol, title: item.label, about: item.about) {
                    if let needs = item.needs, !needs.isEmpty { Text(verbatim: needs) }
                }
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("workflow.kind." + item.kind)
            .tag(item.kind)
        }
    }

    private func pick(_ item: WorkflowEdit.Kind) {
        close()
        choose(item, spot)
    }
}
