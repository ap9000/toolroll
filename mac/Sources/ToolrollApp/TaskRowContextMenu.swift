import AppKit
import SwiftUI
import ToolrollCore

struct TaskRowMenuItems: View {
    let store: WorkbenchStore
    let row: WorkRow

    private var isCancellable: Bool { row.status == .needs || row.status == .queued || row.status == .failed }

    var body: some View {
        if store.bulkSelection.count > 1 && store.bulkSelection.contains(row.id) {
            bulkItems
        } else {
            singleItems
        }
    }

    @ViewBuilder private var bulkItems: some View {
        let rows = store.bulkSelectedRows
        Button {
            Task { [sender = store.sender] in await store.archiveTasks(rows, from: sender) }
        } label: {
            Label("Archive \(rows.count) Tasks", systemImage: "archivebox")
        }
        .disabled(!store.canArchiveTasks || rows.isEmpty)
        Button {
            store.bulkSelection = []
        } label: {
            Label("Clear Selection", systemImage: "xmark.circle")
        }
    }

    @ViewBuilder private var singleItems: some View {
        Button {
            Task { await store.selectTask(row.id) }
        } label: {
            Label("Open", systemImage: "arrow.up.forward.app")
        }
        Button {
            Task {
                await store.selectTask(row.id)
                store.isInspectorVisible = true
                store.inspectorTab = .diff
            }
        } label: {
            Label("View Changes", systemImage: "doc.text.magnifyingglass")
        }
        Button {
            Task { [sender = store.sender] in
                await store.selectTask(row.id)
                guard store.still(sender) != nil else { return }
                store.askTaskLead(row)
            }
        } label: {
            Label("Ask the Lead", systemImage: "bubble.left.and.text.bubble.right")
        }
        Button {
            store.openTaskInBrowser(taskId: row.id)
        } label: {
            Label("Open in Browser", systemImage: "safari")
        }
        if isCancellable {
            Divider()
            Button {
                Task { await store.openTaskModelPicker(taskId: row.id) }
            } label: {
                Label("Change Models…", systemImage: "cpu")
            }
        }
        Divider()
        Button {
            copyToPasteboard(row.id)
        } label: {
            Label("Copy Task ID", systemImage: "doc.on.doc")
        }
        Divider()
        if store.canArchiveTasks {
            if row.status == .running {
                Button(role: .destructive) {
                    store.prepareStopAndArchive(row, from: store.sender)
                } label: {
                    Label("Stop & Archive…", systemImage: "stop.circle")
                }
            } else {
                Button {
                    Task { [sender = store.sender] in await store.archiveTask(row, from: sender) }
                } label: {
                    Label("Archive", systemImage: "archivebox")
                }
            }
        } else {
            Button {
                store.openTaskInBrowser(taskId: row.id)
            } label: {
                Label("Archive in Browser…", systemImage: "archivebox")
            }
        }
        if isCancellable {
            if store.canArchiveTasks {
                Button(role: .destructive) {
                    Task { [sender = store.sender] in await store.prepareCancel(taskId: row.id, alsoArchive: false, from: sender) }
                } label: {
                    Label("Cancel Task…", systemImage: "xmark.circle")
                }
            } else {
                Button {
                    store.openTaskInBrowser(taskId: row.id)
                } label: {
                    Label("Cancel in Browser…", systemImage: "xmark.circle")
                }
            }
        }
    }
}

struct ArchivedRowMenuItems: View {
    let store: WorkbenchStore
    let row: WorkRow

    var body: some View {
        Button {
            Task { await store.selectTask(row.id) }
        } label: {
            Label("Open", systemImage: "arrow.up.forward.app")
        }
        Button {
            Task { [sender = store.sender] in await store.restoreTask(taskId: row.id, from: sender) }
        } label: {
            Label("Restore", systemImage: "arrow.uturn.backward")
        }
        .disabled(!store.canArchiveTasks)
        Button {
            store.openTaskInBrowser(taskId: row.id)
        } label: {
            Label("Open in Browser", systemImage: "safari")
        }
        Divider()
        Button {
            copyToPasteboard(row.id)
        } label: {
            Label("Copy Task ID", systemImage: "doc.on.doc")
        }
    }
}

struct CliThreadMenuItems: View {
    let thread: LocalCliThread

    var body: some View {
        Button {
            copyToPasteboard(thread.resumeCommand)
        } label: {
            Label("Copy Resume Command", systemImage: "terminal")
        }
        Button {
            copyToPasteboard(thread.sessionId)
        } label: {
            Label("Copy Session ID", systemImage: "doc.on.doc")
        }
        Button {
            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: thread.filePath)])
        } label: {
            Label("Reveal in Finder", systemImage: "folder")
        }
    }
}

struct NoticeActionButton: View {
    let store: WorkbenchStore
    let notice: WorkbenchNotice

    private var effectiveAction: NoticeAction? {
        if let action = notice.action { return action }
        if notice.kind == .refusal && WorkbenchStore.messageSuggestsSignIn(notice.message) {
            return .signIn
        }
        return nil
    }

    var body: some View {
        if let action = effectiveAction {
            switch action {
            case .restore, .restoreAll:
                Button("Undo") {
                    store.notice = nil
                    Task { [sender = store.sender] in await store.performNoticeAction(action, from: sender) }
                }
                .buttonStyle(.plain)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
            case .signIn:
                Button(store.isLocalSession ? "Sign in" : "Reconnect") {
                    store.notice = nil
                    Task { [sender = store.sender] in await store.performNoticeAction(action, from: sender) }
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .fixedSize()
            }
        }
    }
}

struct WorkbenchNoticeBanner: View {
    @Bindable var store: WorkbenchStore
    let notice: WorkbenchNotice
    var horizontalPadding: CGFloat = 20

    var body: some View {
        HStack(spacing: 10) {
            if notice.kind == .refusal {
                StatusGlyph(.failed, animate: false, size: 15)
            } else {
                Image(systemName: "info.circle")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)
                    .accessibilityHidden(true)
            }
            Text(notice.message)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(ToolrollPalette.ink)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            NoticeActionButton(store: store, notice: notice)
            Button {
                store.notice = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Dismiss")
            .accessibilityLabel("Dismiss notice")
        }
        .padding(.horizontal, horizontalPadding)
        .padding(.vertical, 9)
        .background(notice.kind == .refusal ? ToolrollPalette.danger.opacity(0.10) : Color.clear)
        .workspaceStrip(ToolrollPalette.raised)
    }
}

struct CancelConfirmation: ViewModifier {
    @Bindable var store: WorkbenchStore

    func body(content: Content) -> some View {
        content.confirmationDialog(
            title,
            isPresented: Binding(get: { store.pendingCancel != nil }, set: { if !$0 { store.pendingCancel = nil } }),
            titleVisibility: .visible,
            presenting: store.pendingCancel
        ) { pending in
            Button(confirmLabel(pending), role: .destructive) {
                Task { [sender = store.sender] in await store.confirmCancel(pending, from: sender) }
            }
            Button("Keep Task", role: .cancel) { store.pendingCancel = nil }
        } message: { pending in
            Text(detail(pending))
        }
    }

    private func confirmLabel(_ pending: PendingCancel) -> String {
        if pending.stopLiveRun { return "Stop & Archive" }
        return pending.alsoArchive ? "Cancel & Archive" : "Cancel Task"
    }

    private var title: String {
        guard let pending = store.pendingCancel else { return "Cancel task?" }
        if pending.stopLiveRun { return "Stop and archive \u{201C}\(pending.title)\u{201D}?" }
        return "Cancel \u{201C}\(pending.title)\u{201D}?"
    }

    private func detail(_ pending: PendingCancel) -> String {
        if pending.stopLiveRun {
            return "This stops the running agent and moves the task to Archive. You can restore it later."
        }
        let run = pending.shownRun.map { " Last run #\($0)." } ?? ""
        let state = pending.state.prefix(1).uppercased() + pending.state.dropFirst()
        return "\(state).\(run) This can't be undone."
    }
}

struct ModelPickConfirmation: ViewModifier {
    @Bindable var store: WorkbenchStore

    func body(content: Content) -> some View {
        content.confirmationDialog(
            "Switch to \(store.pendingModelPick?.label ?? "this model")?",
            isPresented: Binding(get: { store.pendingModelPick != nil }, set: { if !$0 { store.pendingModelPick = nil } }),
            titleVisibility: .visible,
            presenting: store.pendingModelPick
        ) { pick in
            Button("From the Next Turn") { Task { [sender = store.sender] in await store.applyModelPick(pick, when: "next-run", from: sender) } }
            Button("Restart Now") { Task { [sender = store.sender] in await store.applyModelPick(pick, when: "restart", from: sender) } }
            Button("Cancel", role: .cancel) { store.pendingModelPick = nil }
        } message: { pick in
            Text("An agent is working on this task. The \(pick.phase == "plan" ? "planner" : "builder") can switch when this run ends, or restart now.")
        }
    }
}

private func copyToPasteboard(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
}
