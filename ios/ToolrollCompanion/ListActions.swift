import Observation
import SwiftUI
import ToolrollCompanionCore

/// Shared list-level presentation host for row actions (Stop confirmation, Delete confirmation,
/// and action failures). Hoisting these 3 modals out of individual `List` rows eliminates hundreds
/// of per-row SwiftUI presentation hosts that otherwise stall scrolling and list diffing.
@MainActor
@Observable
final class RowActionDialogs {
    struct StopTarget {
        let taskId: String
        let title: String
        let run: Int
    }

    struct DeleteTarget {
        let title: String
        let detail: String
        let perform: @MainActor () -> Void
    }

    struct Failure {
        let title: String
        let message: String
    }

    var stopTarget: StopTarget?
    var deleteTarget: DeleteTarget?
    var failure: Failure?
    @ObservationIgnored private var busyIds: Set<String> = []

    func requestStop(taskId: String, title: String, run: Int) {
        stopTarget = StopTarget(taskId: taskId, title: title, run: run)
    }

    func requestDelete(title: String, detail: String, perform: @escaping @MainActor () -> Void) {
        deleteTarget = DeleteTarget(title: title, detail: detail, perform: perform)
    }

    func reportFailure(title: String, message: String) {
        failure = Failure(title: title, message: message)
    }

    func run(
        id: String,
        app: CompanionAppState,
        failureTitle: String = "Couldn’t change this item",
        change: @escaping @MainActor () async throws -> Void
    ) {
        guard busyIds.insert(id).inserted else { return }
        let scope = app.canvasSession
        Task { [weak self] in
            defer { self?.busyIds.remove(id) }
            guard scope == app.canvasSession else { return }
            do {
                try await change()
                if scope == app.canvasSession { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
            } catch is CancellationError {
            } catch {
                guard scope == app.canvasSession else { return }
                let message = (error as? ApprovalLocalRefusal)?.message
                    ?? (error as? CompanionRPCError)?.message
                    ?? loadFailureMessage(error)
                self?.failure = Failure(title: failureTitle, message: message)
            }
        }
    }

    func reset() {
        stopTarget = nil
        deleteTarget = nil
        failure = nil
        busyIds.removeAll()
    }
}

private struct RowActionDialogsModifier: ViewModifier {
    @Bindable var dialogs: RowActionDialogs
    let app: CompanionAppState

    func body(content: Content) -> some View {
        content
            .confirmationDialog(
                "Stop this task?",
                isPresented: Binding(get: { dialogs.stopTarget != nil }, set: { if !$0 { dialogs.stopTarget = nil } }),
                titleVisibility: .visible,
                presenting: dialogs.stopTarget
            ) { target in
                Button("Stop task", role: .destructive) {
                    dialogs.stopTarget = nil
                    let scope = app.canvasSession
                    Task {
                        guard scope == app.canvasSession else { return }
                        do {
                            _ = try await app.stopTask(taskId: target.taskId, run: target.run)
                        } catch {
                            if scope == app.canvasSession {
                                dialogs.reportFailure(title: "Couldn't stop", message: loadFailureMessage(error))
                            }
                        }
                    }
                }
                Button("Cancel", role: .cancel) { dialogs.stopTarget = nil }
            } message: { target in
                Text(target.title)
            }
            .alert(
                dialogs.deleteTarget.map { "Delete “\($0.title)”?" } ?? "Delete?",
                isPresented: Binding(get: { dialogs.deleteTarget != nil }, set: { if !$0 { dialogs.deleteTarget = nil } }),
                presenting: dialogs.deleteTarget
            ) { target in
                Button("Delete", role: .destructive) {
                    dialogs.deleteTarget = nil
                    target.perform()
                }
                Button("Cancel", role: .cancel) { dialogs.deleteTarget = nil }
            } message: { target in
                Text(target.detail)
            }
            .background {
                Color.clear
                    .alert(
                        dialogs.failure?.title ?? "",
                        isPresented: Binding(get: { dialogs.failure != nil }, set: { if !$0 { dialogs.failure = nil } }),
                        presenting: dialogs.failure
                    ) { _ in
                        Button("OK", role: .cancel) { dialogs.failure = nil }
                    } message: { failure in
                        Text(failure.message)
                    }
            }
            .onChange(of: app.canvasSession) { _, _ in dialogs.reset() }
    }
}

extension View {
    func rowActionDialogs(_ dialogs: RowActionDialogs, app: CompanionAppState) -> some View {
        modifier(RowActionDialogsModifier(dialogs: dialogs, app: app))
    }
}

private struct OptionalSwipeActions<Actions: View>: ViewModifier {
    let enabled: Bool
    let edge: HorizontalEdge
    let allowsFullSwipe: Bool
    @ViewBuilder let actions: () -> Actions

    @ViewBuilder
    func body(content: Content) -> some View {
        if enabled {
            content.swipeActions(edge: edge, allowsFullSwipe: allowsFullSwipe, content: actions)
        } else {
            content
        }
    }
}

/// Zero-`@State` row actions for lists that already hoist confirmations and error alerts into a
/// shared `RowActionDialogs` host, avoiding per-row state boxes and dead swipe/modal modifiers.
struct HostedListActions<Extra: View, Preview: View>: ViewModifier {
    let app: CompanionAppState
    let id: String
    let title: String
    var link: URL?
    var archived = false
    var pinnedOverride: Bool? = nil
    var canPin = true
    var canFile = true
    var canSwipe = true
    var select: (() -> Void)?
    var deleteDetail = "You can restore it from Archived."
    let dialogs: RowActionDialogs
    var file: ((TaskFiling, Bool) async throws -> Void)?
    @ViewBuilder var extra: () -> Extra
    @ViewBuilder var preview: () -> Preview

    private var pinned: Bool { pinnedOverride ?? (app.listState(for: id) == .pinned) }
    private var showsLeadingSwipe: Bool { canPin && app.supportsLists && app.canRunActions && !archived }
    private var showsTrailingSwipe: Bool { canFile && canSwipe && app.canRunActions }

    @ViewBuilder private func context(_ content: Content) -> some View {
        if let select, canFile, !archived, app.canSelectThreads {
            content.modifier(HoldToSelect(app: app, enabled: canFile, select: select))
        } else if Preview.self == EmptyView.self {
            content.contextMenu { menu }
        } else {
            content.contextMenu { menu } preview: { preview() }
        }
    }

    func body(content: Content) -> some View {
        context(content)
            .accessibilityActions { menu }
            .modifier(OptionalSwipeActions(enabled: showsLeadingSwipe, edge: .leading, allowsFullSwipe: true) {
                pinButton.tint(.orange)
            })
            .modifier(OptionalSwipeActions(enabled: showsTrailingSwipe, edge: .trailing, allowsFullSwipe: true) {
                archiveButton(swipe: true).tint(.blue)
                if !archived {
                    Button("Delete", systemImage: "trash") { triggerDelete() }.tint(.red)
                }
            })
    }

    private func triggerDelete() {
        dialogs.requestDelete(title: title, detail: deleteDetail) { apply(.delete) }
    }

    @ViewBuilder private var pinButton: some View {
        if canPin && app.supportsLists && app.canRunActions && !archived {
            Button(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin") {
                let state: ListState = pinned ? .normal : .pinned
                dialogs.run(id: id, app: app) { try await app.setListItem(id, to: state) }
            }
        }
    }

    private func archiveButton(swipe: Bool) -> some View {
        Button(archived ? "Restore" : "Archive", systemImage: archived ? "arrow.uturn.backward" : "archivebox") {
            apply(archived ? .restore : .archive, swipe: swipe)
        }
    }

    @ViewBuilder private var menu: some View {
        extra()
        pinButton
        if let link {
            Button("Copy link", systemImage: "link") { UIPasteboard.general.url = link }
        }
        if canFile && app.canRunActions {
            archiveButton(swipe: false)
            if !archived {
                Divider()
                Button("Delete", systemImage: "trash", role: .destructive) { triggerDelete() }
                    .tint(.red)
            }
        }
    }

    private func apply(_ operation: TaskFiling, swipe: Bool = false) {
        dialogs.run(id: id, app: app) {
            if let file {
                try await file(operation, swipe)
            } else {
                let state: ListState = operation == .restore ? .normal : operation == .delete ? .deleted : .archived
                try await app.setListItem(id, to: state)
            }
        }
    }
}

/// A card holds buttons of its own: its words take the hold, and the whole row takes the swipes, which a list
/// reads only from the row itself.
enum RowActionPart { case all, hold, swipe }

/// A shared menu for the three ways to invoke a row action. Only Archive (or Restore)
/// leads the trailing edge. A destructive role on a swipe would animate removal before consent.
struct ListActions<Extra: View, Preview: View>: ViewModifier {
    let app: CompanionAppState
    let id: String
    let title: String
    var part = RowActionPart.all
    var link: URL?
    var archived = false
    var pinnedOverride: Bool? = nil
    var canPin = true
    var canFile = true
    var canSwipe = true
    var select: (() -> Void)?
    var deleteDetail = "You can restore it from Archived."
    var dialogs: RowActionDialogs? = nil
    var file: ((TaskFiling, Bool) async throws -> Void)?
    @ViewBuilder var extra: () -> Extra
    @ViewBuilder var preview: () -> Preview
    @State private var confirming = false
    @State private var failure: String?
    @State private var busy = false

    private var pinned: Bool { pinnedOverride ?? (app.listState(for: id) == .pinned) }

    @ViewBuilder private func context(_ content: Content) -> some View {
        if let select, canFile, !archived, app.canSelectThreads {
            content.modifier(HoldToSelect(app: app, enabled: canFile, select: select))
        } else if Preview.self == EmptyView.self {
            content.contextMenu { menu }
        } else {
            content.contextMenu { menu } preview: { preview() }
        }
    }

    @ViewBuilder private func parts(_ content: Content) -> some View {
        switch part {
        case .all: swipes(held(content))
        case .hold: held(content)
        case .swipe: swipes(content)
        }
    }

    private func held(_ content: Content) -> some View { context(content).accessibilityActions { menu } }

    private func swipes(_ content: some View) -> some View {
        content
            .swipeActions(edge: .leading) { pinButton.tint(.orange) }
            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                if canFile && canSwipe && app.canRunActions {
                    archiveButton(swipe: true).tint(.blue)
                    if !archived {
                        Button("Delete", systemImage: "trash") { triggerDelete() }.tint(.red)
                    }
                }
            }
    }

    @ViewBuilder
    func body(content: Content) -> some View {
        let base = parts(content)
        if dialogs != nil {
            base
        } else {
            base
                .alert("Delete “\(title)”?", isPresented: $confirming) {
                    Button("Delete", role: .destructive) { apply(.delete) }
                    Button("Cancel", role: .cancel) {}
                } message: { Text(deleteDetail) }
                .background {
                    Color.clear
                        .alert("Couldn’t change this item", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
                            Button("OK", role: .cancel) {}
                        } message: { Text(failure ?? "") }
                }
        }
    }

    private func triggerDelete() {
        if let dialogs {
            dialogs.requestDelete(title: title, detail: deleteDetail) { apply(.delete) }
        } else {
            confirming = true
        }
    }

    @ViewBuilder private var pinButton: some View {
        if canPin && app.supportsLists && app.canRunActions && !archived {
            Button(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin") {
                let state: ListState = pinned ? .normal : .pinned
                perform { try await app.setListItem(id, to: state) }
            }
        }
    }

    private func archiveButton(swipe: Bool) -> some View {
        Button(archived ? "Restore" : "Archive", systemImage: archived ? "arrow.uturn.backward" : "archivebox") {
            apply(archived ? .restore : .archive, swipe: swipe)
        }
    }

    @ViewBuilder private var menu: some View {
        extra()
        pinButton
        if let link {
            Button("Copy link", systemImage: "link") { UIPasteboard.general.url = link }
        }
        if canFile && app.canRunActions {
            archiveButton(swipe: false)
            if !archived {
                Divider()
                Button("Delete", systemImage: "trash", role: .destructive) { triggerDelete() }
                    .tint(.red)
            }
        }
    }

    private func apply(_ operation: TaskFiling, swipe: Bool = false) {
        perform {
            if let file {
                try await file(operation, swipe)
            } else {
                let state: ListState = operation == .restore ? .normal : operation == .delete ? .deleted : .archived
                try await app.setListItem(id, to: state)
            }
        }
    }

    private func perform(_ change: @escaping @MainActor () async throws -> Void) {
        if let dialogs {
            dialogs.run(id: id, app: app, change: change)
            return
        }
        guard !busy else { return }
        let scope = app.canvasSession
        busy = true
        Task {
            defer { busy = false }
            guard scope == app.canvasSession else { return }
            do {
                try await change()
                if scope == app.canvasSession { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
            } catch is CancellationError {
            } catch {
                guard scope == app.canvasSession else { return }
                failure = (error as? ApprovalLocalRefusal)?.message ?? (error as? CompanionRPCError)?.message ?? loadFailureMessage(error)
            }
        }
    }
}

struct RowPin: View {
    let pinned: Bool
    init(_ pinned: Bool) { self.pinned = pinned }
    var body: some View {
        if pinned {
            Image(systemName: "pin.fill").font(.caption)
                .foregroundStyle(.secondary).accessibilityLabel("Pinned")
        }
    }
}
