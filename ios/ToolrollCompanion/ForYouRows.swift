import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

/// What is on screen stays put while a finger is on the list: a read that lands meanwhile is drawn when it stops.
struct HoldWhileScrolling: ViewModifier {
    let page: InboxPage?
    @Binding var held: InboxPage?

    func body(content: Content) -> some View {
        if #available(iOS 18, *) {
            content
                .onScrollPhaseChange { _, phase in held = phase == .idle ? nil : held ?? page }
                .onDisappear { held = nil }
        } else {
            content
        }
    }
}

/// A grouped task keeps its row's own swipes and long press. One this phone hasn't read has only its tap.
struct GroupedRowActions: ViewModifier {
    let app: CompanionAppState
    let row: WorkRow?
    let select: ((String) -> Void)?
    let open: (String) -> Void
    let watch: (WorkRow, Int) -> Void

    @ViewBuilder func body(content: Content) -> some View {
        if let row {
            content.modifier(WorkRowPeekContextMenu(
                appState: app, row: row, steps: app.steps(row.id).value, liveTile: app.liveTile(for: row.id),
                onOpen: { open(row.id) }, onWatchLive: { watch(row, $0) },
                select: select.map { enter in { enter(row.id) } }
            ))
        } else {
            content
        }
    }
}

/// A task held up by others: its row opens it, and the line under the title opens what it waits for.
struct WaitingRow: View {
    let row: WorkRow
    let waits: [LinkedWords]
    let steps: StepCards?
    let tile: LiveFleetTile?
    let offline: Bool
    var chevron = true
    let open: (String) -> Void

    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: -1) {
                Button { open(row.id) } label: {
                    WorkRowCard(row: row, steps: steps, diff: nil, liveTile: tile, offline: offline)
                }
                .buttonStyle(.plain)
                WaitsForText(waits, open: open)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, Self.text)
                    .padding(.bottom, 5)
                    .contentShape(Rectangle())
                    .onTapGesture { open(row.id) }
            }
            if chevron { Image(systemName: "chevron.right").foregroundStyle(.tertiary).accessibilityHidden(true) }
        }
    }

    /// Where WorkRowCard's words start: its face and the space after it.
    private static let text: CGFloat = 59
}
