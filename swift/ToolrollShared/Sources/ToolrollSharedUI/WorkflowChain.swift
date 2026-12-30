import CoreTransferable
import SwiftUI
import ToolrollShared

/// A block on its way to a new place, from the tray or from elsewhere in the chain.
enum WorkflowDrag: Codable, Transferable {
    case kind(String), step(String)

    static var transferRepresentation: some TransferRepresentation { CodableRepresentation(contentType: .json) }
}

/// What a chain lets a person do. The editor owns the draft and makes every change to it.
struct WorkflowChainActions {
    let editable: Bool
    /// Nil is what starts the workflow.
    let select: (String?) -> Void
    let drop: (WorkflowDrag, WorkflowEdit.Spot) -> Bool
    let menu: (WorkflowValue) -> AnyView
    @Binding var adding: WorkflowEdit.Spot?
    let library: (WorkflowEdit.Spot) -> AnyView
    /// The iPhone has no tray, so a main chain that ends in Finish still offers a place: after the block last opened.
    var next: WorkflowEdit.Spot?
    /// Where a step is being said.
    var slot: WorkflowSaySlot?
    /// Blocks kept from words since the editor opened. No request has been through them.
    var untried: Set<String> = []
    /// Thumb-friendly explicit step reordering on iPhone (no hidden drag-only or long-press gestures).
    var canMoveUp: (String) -> Bool = { _ in false }
    var canMoveDown: (String) -> Bool = { _ in false }
    var moveUp: (String) -> Void = { _ in }
    var moveDown: (String) -> Void = { _ in }
}

/// The workflow as blocks that lock together. Both apps draw it here.
struct WorkflowChain: View {
    let edit: WorkflowEdit
    let draft: WorkflowEdit.Draft
    let outline: WorkflowOutline
    let selected: String?
    /// The Mac shows what starts the workflow beside it, so that block can be the selected one.
    var selectsStart = false
    let words: WorkflowWords?
    let actions: WorkflowChainActions
    let width: CGFloat

    static let startID = "start/"

    var body: some View {
        let scene = Scene(edit: edit, draft: draft, notes: outline.notes, selected: selected, words: words, actions: actions)
        VStack(alignment: .leading, spacing: 24) {
            VStack(alignment: .leading, spacing: WorkflowMetrics.gap) {
                Landing(scene: scene, spot: outline.main.spot, joins: true) {
                    let begins = edit.firstBegins(in: draft)
                    WorkflowBlockCard(tile: WorkflowTile(symbol: begins[0].symbol, color: "start", side: WorkflowMetrics.tile),
                                      lines: begins.map { .init(parts: [.init(text: $0.words)], gives: $0.gives) },
                                      step: Self.startID, words: nil, tab: outline.main.spot != nil && (!outline.main.links.isEmpty || actions.editable),
                                      selected: selectsStart && selected == nil, identifier: "workflow.begin",
                                      tap: { actions.select(nil) }, actions: {})
                }
                .zIndex(100)
                Links(chain: outline.main, scene: scene, width: width, joined: outline.main.spot != nil, main: true)
            }
            ForEach(outline.detours + outline.loose) { Lane(chain: $0, scene: scene, width: width) }
        }
        .frame(width: width, alignment: .leading)
    }

    fileprivate struct Scene {
        let edit: WorkflowEdit
        let draft: WorkflowEdit.Draft
        let notes: [String: [String]]
        let selected: String?
        let words: WorkflowWords?
        let actions: WorkflowChainActions

        func title(_ id: String) -> String {
            guard let step = draft.step(id) else { return "" }
            return edit.isNamed(step) ? step.title : edit.kind(of: step)?.name ?? step.title
        }

        /// An answer's way is set in the list of answers.
        static func setting(_ link: String) -> String {
            ["options", "routes", "sort.answers"].first { link.hasPrefix($0 + ".") } ?? (link == "limit.to" ? "limit" : link)
        }
    }

    /// A place a dragged block can land. The gap opens right under what it follows.
    private struct Landing<Above: View>: View {
        let scene: Scene
        let spot: WorkflowEdit.Spot?
        let joins: Bool
        @ViewBuilder let above: () -> Above
        @Environment(\.toolrollThemeColors) private var colors
        @Environment(\.dynamicTypeSize) private var size
        @Environment(\.accessibilityReduceMotion) private var still
        /// Its own, so that a block carried past only draws the places it enters and leaves.
        @State private var over = false

        var body: some View {
            if let spot, scene.actions.editable {
                VStack(alignment: .leading, spacing: WorkflowMetrics.gap) {
                    above().zIndex(1)
                    if let slot = scene.actions.slot, slot.spot == spot { slot.view(joins).id(WorkflowSaySlot.id) }
                    if over {
                        RoundedRectangle(cornerRadius: WorkflowMetrics.radius, style: .continuous).fill(colors.tint.opacity(0.16))
                            .frame(height: 44 + (joins ? WorkflowTab.height(size) : 0))
                            .accessibilityHidden(true)
                    }
                }
                .contentShape(Rectangle())
                .dropDestination(for: WorkflowDrag.self) { items, _ in
                    over = false
                    return items.first.map { scene.actions.drop($0, spot) } ?? false
                } isTargeted: { new in
                    withAnimation(still ? nil : .easeOut(duration: DesignTokens.motionFast)) { over = new }
                }
            } else { above() }
        }
    }

    /// A named chain: an answer's, or one of the ways things can go wrong.
    private struct Lane: View {
        let chain: WorkflowOutline.Chain
        let scene: Scene
        let width: CGFloat

        var body: some View {
            VStack(alignment: .leading, spacing: 6) {
                Landing(scene: scene, spot: chain.spot, joins: false) {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        Image(systemName: "arrow.turn.down.right").imageScale(.small).accessibilityHidden(true)
                        Text(verbatim: chain.label ?? "").fixedSize(horizontal: false, vertical: true)
                    }
                    .font(DesignTokens.typeCallout.weight(.semibold)).foregroundStyle(.secondary)
                    .padding(.leading, WorkflowMetrics.pad)
                    .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
                }
                VStack(alignment: .leading, spacing: WorkflowMetrics.gap) { Links(chain: chain, scene: scene, width: width, joined: false, main: false) }
            }
            .frame(width: width, alignment: .leading)
        }
    }

    /// One block and the place under it. In a long workflow only the ones that change are drawn again.
    private struct Row: View, Equatable {
        struct Shown: Equatable {
            let step: WorkflowValue
            let said: WorkflowSentence
            let revision: Int
            let asides: [WorkflowSentence]
            let begins, notes: [String]
            let spot: WorkflowEdit.Spot?
            let joined, narrow, tab, selected, editable, untried, says, canMoveUp, canMoveDown: Bool
            let open: WorkflowWord?
        }
        let shown: Shown
        /// What it does goes to the editor, which answers from the draft as it is then.
        let scene: Scene

        nonisolated static func == (a: Self, b: Self) -> Bool { a.shown == b.shown }

        var body: some View {
            Landing(scene: scene, spot: shown.spot, joins: true) { block.contextMenu { menu } }
        }

        private var menu: some View { WorkflowBlockMenu { scene.actions.menu(shown.step) } }

        @ViewBuilder private var block: some View {
            let step = shown.step, kind = scene.edit.kind(of: step)
            let canMove = shown.editable && scene.edit.canMove(step)
            let card = WorkflowBlockCard(
                tile: WorkflowTile(kind, side: WorkflowMetrics.tile), lines: [shown.said], name: shown.said.name, asides: shown.asides,
                begins: shown.begins, notes: shown.notes,
                how: scene.edit.how(step), step: step.id, words: shown.editable ? scene.words : nil, joined: shown.joined, narrow: shown.narrow,
                tab: shown.tab, selected: shown.selected, untried: shown.untried, identifier: "workflow.step." + step.id,
                onMoveUp: canMove && shown.canMoveUp ? { scene.actions.moveUp(step.id) } : nil,
                onMoveDown: canMove && shown.canMoveDown ? { scene.actions.moveDown(step.id) } : nil,
                onInsertAfter: shown.editable ? shown.spot.map { spot in { scene.actions.adding = spot } } : nil,
                tap: { scene.actions.select(step.id) }, actions: { menu })
            if canMove {
                card.draggable(WorkflowDrag.step(step.id)) { WorkflowLift(kind: kind, words: shown.said.text) }
            } else { card }
        }
    }

    private struct Links: View {
        let chain: WorkflowOutline.Chain
        let scene: Scene
        let width: CGFloat
        /// Whether what comes before hangs its tab into the first block.
        let joined: Bool
        let main: Bool

        var body: some View {
            ForEach(Array(chain.links.enumerated()), id: \.element.id) { index, link in
                if let step = scene.draft.step(link.id) {
                    Row(shown: shown(step, link, joined: index > 0 ? chain.links[index - 1].spot != nil : joined, last: index == chain.links.count - 1),
                        scene: scene)
                        .equatable()
                        .zIndex(Double(chain.links.count - index))
                        .id(link.id)
                    if !link.ways.isEmpty { Ways(chains: link.ways, scene: scene, width: width).padding(.top, 14) }
                }
            }
            end
            if main, !chain.takesMore, scene.actions.editable, let spot = scene.actions.next {
                WorkflowAddRow(spot: spot, actions: scene.actions, main: true)
            }
        }

        private func shown(_ step: WorkflowValue, _ link: WorkflowOutline.Link, joined: Bool, last: Bool) -> Row.Shown {
            let editable = scene.actions.editable
            #if os(iOS)
            let movable = editable && scene.edit.canMove(step)
            let canMoveUp = movable && scene.actions.canMoveUp(step.id)
            let canMoveDown = movable && scene.actions.canMoveDown(step.id)
            #else
            let canMoveUp = false
            let canMoveDown = false
            #endif
            return .init(
                step: step, said: scene.edit.sentence(of: step, in: scene.draft), revision: scene.edit.revision,
                asides: link.asides.map { aside in
                    .init(parts: [.init(text: aside.label + (aside.back ? ", goes back to " : ", goes to ")),
                                  .init(text: scene.title(aside.target), path: Scene.setting(aside.id))])
                },
                begins: link.begins, notes: scene.notes[link.id] ?? [], spot: link.spot, joined: joined, narrow: !Self.wide || width < 340, tab: link.spot != nil && (!last || editable || chain.end != .open),
                selected: scene.selected == step.id, editable: editable, untried: scene.actions.untried.contains(step.id),
                says: link.spot != nil && scene.actions.slot?.spot == link.spot,
                canMoveUp: canMoveUp,
                canMoveDown: canMoveDown,
                open: scene.words?.open.flatMap { $0.step == step.id ? $0 : nil })
        }

        @ViewBuilder private var end: some View {
            let last = chain.links.last
            let spot = last.map(\.spot) ?? chain.spot
            Group {
                switch chain.end {
                case .finished: EmptyView()
                case .closed: words([.init(text: "Ends here")])
                case .joins(let id): words([.init(text: "Goes on to "), .init(text: scene.title(id), path: spot.map { Scene.setting($0.link) })])
                case .back(let id): words([.init(text: "Goes back to "), .init(text: scene.title(id), path: spot.map { Scene.setting($0.link) })])
                case .open:
                    if let spot, scene.actions.editable { WorkflowAddRow(spot: spot, actions: scene.actions, main: main) }
                }
            }
            .padding(.top, last == nil && !joined ? 0 : tabRoom)
        }

        #if os(macOS)
        private static let wide = true
        #else
        private static let wide = false
        #endif

        @Environment(\.dynamicTypeSize) private var size
        private var tabRoom: CGFloat { WorkflowTab.height(size) + 4 }

        private func words(_ parts: [WorkflowSentence.Part]) -> some View {
            let words = scene.actions.editable ? scene.words : nil
            return WorkflowSentenceView(parts: parts, step: chain.links.last?.id ?? chain.spot?.after ?? "", place: "end/" + chain.id, words: words)
                .font(DesignTokens.typeCallout).foregroundStyle(.secondary)
                .padding(.leading, WorkflowMetrics.pad)
                #if os(iOS)
                .frame(minHeight: DesignTokens.targetTouch)
                #endif
                .background { Color.clear.accessibilityElement().accessibilityLabel(Text(verbatim: parts.map(\.text).joined())) }
                .contentShape(Rectangle())
                .workflowTaps(words)
        }
    }

    /// Side by side where each still has room for a sentence, one under the other where it doesn't.
    private struct Ways: View {
        let chains: [WorkflowOutline.Chain]
        let scene: Scene
        let width: CGFloat

        var body: some View {
            #if os(macOS)
            let least: CGFloat = 230, between: CGFloat = 16
            let each = (width - between * CGFloat(chains.count - 1)) / CGFloat(max(1, chains.count))
            let beside = each >= least
            #else
            let each = width, between: CGFloat = 0, beside = false
            #endif
            if beside {
                HStack(alignment: .top, spacing: between) { ForEach(chains) { Lane(chain: $0, scene: scene, width: each) } }
            } else {
                VStack(alignment: .leading, spacing: 20) { ForEach(chains) { Lane(chain: $0, scene: scene, width: max(width - 16, 120)) } }
                    .padding(.leading, 16)
            }
        }
    }
}

/// What a block can do, worked out when it is asked for.
struct WorkflowBlockMenu: View {
    let items: () -> AnyView
    init(_ items: @escaping () -> AnyView) { self.items = items }
    var body: some View { items() }
}

/// The block as it is carried.
private struct WorkflowLift: View {
    let kind: WorkflowEdit.Kind?
    let words: String
    @Environment(\.colorScheme) private var scheme
    @Environment(\.toolrollThemeColors) private var colors

    var body: some View {
        HStack(spacing: 12) {
            WorkflowTile(kind, side: WorkflowMetrics.tile)
            Text(verbatim: words).font(DesignTokens.typeBody.weight(.medium)).foregroundStyle(.primary).lineLimit(2)
        }
        .padding(WorkflowMetrics.pad)
        .frame(maxWidth: 300, alignment: .leading)
        .background(colors.workflowBlock(scheme), in: RoundedRectangle(cornerRadius: WorkflowMetrics.radius, style: .continuous))
        #if os(iOS)
        .contentShape(.dragPreview, RoundedRectangle(cornerRadius: WorkflowMetrics.radius, style: .continuous))
        #endif
    }
}

struct WorkflowAddRow: View {
    let spot: WorkflowEdit.Spot
    let actions: WorkflowChainActions
    let main: Bool

    @ViewBuilder var body: some View {
        // While a step is being said here, its place is what shows.
        if actions.slot?.spot != spot { button }
    }

    private var button: some View {
        Button { actions.adding = spot } label: {
            Label("Add step", systemImage: "plus.circle.fill")
                .font(DesignTokens.typeCallout.weight(.semibold))
                .foregroundStyle(DesignTokens.tintAction)
                #if os(iOS)
                .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch)
                .padding(.horizontal, 14)
                .background(DesignTokens.tintAction.opacity(0.10), in: RoundedRectangle(cornerRadius: WorkflowMetrics.radius, style: .continuous))
                #else
                .frame(minHeight: DesignTokens.targetTouch)
                .contentShape(Rectangle())
                #endif
        }
        .buttonStyle(.plain)
        #if os(macOS)
        .tint(.accentColor)
        .popover(isPresented: Binding(get: { actions.adding == spot }, set: { if !$0, actions.adding == spot { actions.adding = nil } })) { actions.library(spot) }
        .padding(.leading, WorkflowMetrics.pad)
        #endif
        .accessibilityIdentifier(main ? "workflow.add" : "workflow.add." + spot.id)
    }
}
