import SwiftUI
import ToolrollCompanionCore

/// A shared menu for the three ways to invoke a row action. Only Archive (or Restore)
/// leads the trailing edge. A destructive role on a swipe would animate removal before consent.
struct ListActions<Extra: View, Preview: View>: ViewModifier {
    let app: CompanionAppState
    let id: String
    let title: String
    var link: URL?
    var archived = false
    var canPin = true
    var canFile = true
    var canSwipe = true
    var select: (() -> Void)?
    var deleteDetail = "You can restore it from Archived."
    var file: ((TaskFiling, Bool) async throws -> Void)?
    @ViewBuilder var extra: () -> Extra
    @ViewBuilder var preview: () -> Preview
    @State private var confirming = false
    @State private var failure: String?
    @State private var busy = false

    private var pinned: Bool { app.listState(for: id) == .pinned }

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
            .swipeActions(edge: .leading) { pinButton.tint(.orange) }
            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                if canFile && canSwipe && app.canRunActions {
                    archiveButton(swipe: true).tint(.blue)
                    if !archived {
                        Button("Delete", systemImage: "trash") { confirming = true }.tint(.red)
                    }
                }
            }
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
                Button("Delete", systemImage: "trash", role: .destructive) { confirming = true }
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
