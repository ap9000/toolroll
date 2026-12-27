import SwiftUI
import ToolrollShared

/// Every kind of block to choose from: a sheet on the iPhone, a popover beside what opened it on the Mac.
public struct WorkflowStepLibrary: View {
    private let source: WorkflowEdit
    private let spots: [WorkflowEdit.Spot]
    private let fits: (WorkflowEdit.Kind, WorkflowEdit.Spot) -> Bool
    private let offers: (WorkflowEdit.Kind) -> Bool
    private let choose: (WorkflowEdit.Kind, WorkflowEdit.Spot?) -> Void
    private let close: () -> Void
    @State private var search = ""
    @State private var spot: WorkflowEdit.Spot?
    @FocusState private var searching: Bool
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.dynamicTypeSize) private var size

    public init(source: WorkflowEdit, spots: [WorkflowEdit.Spot] = [], spot: WorkflowEdit.Spot? = nil,
                fits: @escaping (WorkflowEdit.Kind, WorkflowEdit.Spot) -> Bool = { _, _ in true },
                offers: @escaping (WorkflowEdit.Kind) -> Bool = { _ in true }, close: @escaping () -> Void,
                choose: @escaping (WorkflowEdit.Kind, WorkflowEdit.Spot?) -> Void) {
        self.source = source
        self.spots = spots
        _spot = State(initialValue: spot)
        self.fits = fits
        self.offers = offers
        self.choose = choose
        self.close = close
    }

    private var title: String {
        guard let spot else { return "Blocks" }
        return spot.after == nil ? "Add at the start" : "Add " + spot.label.prefix(1).lowercased() + spot.label.dropFirst()
    }

    public var body: some View {
        #if os(macOS)
        VStack(alignment: .leading, spacing: 12) {
            place
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary).accessibilityHidden(true)
                TextField("Find a block", text: $search).textFieldStyle(.plain).focused($searching)
                    .accessibilityIdentifier("workflow.search")
                    .onSubmit { if let kind = groups.first?.kinds.first { pick(kind) } }
            }
            .padding(.horizontal, 8).frame(height: 32)
            .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd))
            ScrollView { tiles }
        }
        .padding(16)
        .frame(width: 400, height: 480, alignment: .top)
        .onAppear { searching = true }
        .onExitCommand(perform: close)
        #else
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if search.isEmpty { place }
                    tiles
                }
                .padding(.horizontal, 16).padding(.bottom, 16)
            }
            .background(colors.surfaceWindow)
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Find a block")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: close) } }
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        #endif
    }

    /// The blocks that can go in this place. Finish can't go in front of another block.
    private var groups: [WorkflowTrayGroup] {
        WorkflowTrayGroup.all(source, matching: search) { kind in spot.map { fits(kind, $0) } ?? offers(kind) }
    }

    /// The title says where the block goes, and is where to change it.
    @ViewBuilder private var place: some View {
        if spots.count > 1, spot != nil {
            Menu {
                Picker("Where", selection: $spot) {
                    ForEach(spots) { spot in Text(verbatim: spot.after == nil ? "At the start" : spot.label).tag(Optional(spot)) }
                }
                .pickerStyle(.inline).labelsHidden()
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(verbatim: title).font(DesignTokens.typeTitle2).foregroundStyle(DesignTokens.textPrimary).multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                    Image(systemName: "chevron.up.chevron.down").imageScale(.small).foregroundStyle(.secondary).accessibilityHidden(true)
                }
                #if os(iOS)
                .frame(minHeight: 44)
                #endif
                .contentShape(Rectangle())
            }
            .menuStyle(.button).buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: title)).accessibilityHint("Changes where the block goes")
            .accessibilityIdentifier("workflow.where")
        } else {
            Text(verbatim: title).font(DesignTokens.typeTitle2).accessibilityAddTraits(.isHeader)
        }
    }

    @ViewBuilder private var tiles: some View {
        let groups = groups
        let column = GridItem(.flexible(), spacing: 8, alignment: .top)
        VStack(alignment: .leading, spacing: 8) {
            ForEach(groups) { group in
                WorkflowTrayHeading(label: group.label).padding(.top, group.id == groups.first?.id ? 0 : 12)
                LazyVGrid(columns: size.isAccessibilitySize ? [column] : [column, column], spacing: 8) {
                    ForEach(group.kinds, id: \.kind) { kind in tile(kind) }
                }
            }
            if groups.isEmpty { Text("No matching blocks.").foregroundStyle(.secondary).frame(maxWidth: .infinity).padding(.top, 24) }
        }
    }

    private func tile(_ kind: WorkflowEdit.Kind) -> some View {
        Button { pick(kind) } label: {
            VStack(alignment: .leading, spacing: 8) {
                WorkflowTile(kind, side: WorkflowMetrics.tile)
                Text(verbatim: kind.name).font(DesignTokens.typeBody.weight(.medium)).foregroundStyle(.primary)
                if let needs = kind.needs, !needs.isEmpty {
                    Text(verbatim: needs).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                }
            }
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .padding(12)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .background(Self.fill(colors), in: RoundedRectangle(cornerRadius: WorkflowMetrics.radius, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint(Text(verbatim: kind.block?.does ?? kind.about))
        .accessibilityIdentifier("workflow.kind." + kind.kind)
    }

    private static func fill(_ colors: ThemeColors) -> Color {
        #if os(macOS)
        colors.surfaceField
        #else
        colors.surfaceCell
        #endif
    }

    private func pick(_ kind: WorkflowEdit.Kind) {
        close()
        choose(kind, spot)
    }
}
