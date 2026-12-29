import SwiftUI
import ToolrollCompanionCore
import class ToolrollShared.ScrollPauseGate
import ToolrollSharedUI

/// Signals active scroll phases to `ScrollPauseGate` without writing view `@State`, so starting
/// or stopping a scroll never invalidates the enclosing list.
struct ScrollPauseModifier: ViewModifier {
    let gate: ScrollPauseGate
    let surface: String

    func body(content: Content) -> some View {
        if #available(iOS 18, *) {
            content
                .onScrollPhaseChange { _, phase in
                    let scrolling = phase != .idle
                    #if DEBUG
                    DebugScrollBenchMetrics.mark("scroll_phase:\(phase)")
                    if !scrolling {
                        DebugScrollBenchMetrics.withSpan("scroll_gate.release", detail: surface) {
                            gate.setScrolling(false, surface: surface)
                        }
                    } else {
                        gate.setScrolling(true, surface: surface)
                    }
                    #else
                    gate.setScrolling(scrolling, surface: surface)
                    #endif
                }
                .onDisappear {
                    gate.setScrolling(false, surface: surface)
                }
        } else {
            content
        }
    }
}

extension View {
    func scrollPauseGate(_ gate: ScrollPauseGate, surface: String) -> some View {
        modifier(ScrollPauseModifier(gate: gate, surface: surface))
    }
}

/// Isolated background observer for `app.liveWorkTick` so list views do not subscribe their own
/// `body` to live event ticks when fetched data is unchanged.
struct LiveWorkTickObserver: View {
    let app: CompanionAppState
    let onTick: () -> Void

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .onChange(of: app.liveWorkTick) { _, _ in
                onTick()
            }
    }
}

/// Isolated background observer for one task's `liveTick` so `TaskDetailView` never invalidates on
/// unrelated tasks' live events or on no-op refreshes of its own task.
struct TaskLiveTickObserver: View {
    let taskBox: TaskItemBox
    let onTick: () -> Void

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .onChange(of: taskBox.liveTick) { _, _ in
                onTick()
            }
    }
}

/// A grouped task keeps its row's own swipes and long press. One this phone hasn't read has only its tap.
struct GroupedRowActions: ViewModifier {
    let app: CompanionAppState
    let row: WorkRow?
    var dialogs: RowActionDialogs? = nil
    let select: ((String) -> Void)?
    let open: (String) -> Void
    let watch: (WorkRow, Int) -> Void

    @ViewBuilder func body(content: Content) -> some View {
        if let row {
            GroupedTaskRowContext(
                app: app,
                taskBox: app.taskBox(row.id),
                fallbackRow: row,
                dialogs: dialogs,
                select: select,
                open: open,
                watch: watch
            ) {
                content
            }
        } else {
            content
        }
    }
}

private struct GroupedTaskRowContext<Content: View>: View {
    let app: CompanionAppState
    let taskBox: TaskItemBox
    let fallbackRow: WorkRow
    let dialogs: RowActionDialogs?
    let select: ((String) -> Void)?
    let open: (String) -> Void
    let watch: (WorkRow, Int) -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        let row = taskBox.row ?? fallbackRow
        content().modifier(WorkRowPeekContextMenu(
            appState: app, row: row, steps: taskBox.steps.value, liveTile: taskBox.liveTile,
            listState: taskBox.listState, dialogs: dialogs,
            onOpen: { open(row.id) }, onWatchLive: { watch(row, $0) },
            select: select.map { enter in { enter(row.id) } }
        ))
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
                        .equatable()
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
