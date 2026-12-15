import SwiftUI
import ToolrollSharedUI

/// Work → More → Terminals inset grouped list (design.md §3A).
struct TerminalsListView: View {
    @Bindable var store: PhoneTerminalStore
    let initialProjectName: String?

    @Environment(\.openRoute) private var openRoute
    @Environment(\.toolrollAppearance) private var appearance
    @State private var filterProjectID: String?
    @State private var didApplyInitialFilter = false
    @State private var showNewShell = false
    @State private var unresolved: String?
    @State private var startMessage: String?

    private var groups: [(project: String, projectID: String, sessions: [InteractiveTerminalSession])] {
        store.groupedSessions(projectID: filterProjectID)
    }

    private var filteredProject: TerminalProjectOption? {
        guard let filterProjectID else { return nil }
        return store.projects.first(where: { $0.id == filterProjectID })
    }

    private var eligible: [TerminalProjectOption] {
        store.startProjects.filter { filterProjectID == nil || filterProjectID == $0.id }
    }

    private var needsLocalStart: Bool {
        eligible.isEmpty && store.projects.contains {
            (filterProjectID == nil || $0.id == filterProjectID) && store.startOnMac.contains($0.id)
        }
    }

    private var hasSessions: Bool {
        !groups.isEmpty
    }

    private var showsPlusInBar: Bool {
        !store.listUnreachable && hasSessions && !eligible.isEmpty
    }

    var body: some View {
        Group {
            if !store.loaded {
                ProgressView("Connecting…")
            } else if let pending = store.pendingStart, !hasSessions {
                terminalEmptyState(title: "Shell start unconfirmed", actionTitle: "Check start") {
                    checkStart(pending.operation)
                }
                .disabled(store.starting)
            } else if let failure = store.failure {
                terminalEmptyState(title: failure, actionTitle: nil) {}
            } else if store.listUnreachable {
                terminalEmptyState(
                    title: "Can’t reach \(store.macName)",
                    actionTitle: "Retry"
                ) {
                    if store.demoMode { store.listUnreachable = false } else { Task { await store.refresh() } }
                }
            } else if !hasSessions {
                terminalEmptyState(
                    title: needsLocalStart ? "Start this shell on Mac" : "No open terminals",
                    actionTitle: eligible.isEmpty ? nil : "New shell"
                ) {
                    showNewShell = true
                }
            } else {
                List {
                    if let pending = store.pendingStart {
                        Button("Check shell start") { checkStart(pending.operation) }
                            .disabled(store.starting)
                            .themedRowSurface()
                    }
                    ForEach(groups, id: \.projectID) { group in
                        Section {
                            ForEach(group.sessions) { session in
                                NavigationLink(value: Route.terminalSession(id: session.id, direction: .fullWidth)) {
                                    TerminalSessionRow(session: session)
                                }
                                .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                                .themedRowSurface()
                                .accessibilityIdentifier("terminals.row.\(session.shortID)")
                            }
                        } header: {
                            Text(group.project)
                                .textCase(nil)
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.muted)
                        }
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
                .refreshable {
                    await store.refresh()
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .navigationTitle("Terminals")
        .navigationBarTitleDisplayMode(.inline)
        .modifier(TerminalNavSubtitle(text: store.showsMacSubtitle ? store.macName : nil))
        .toolbar(.hidden, for: .tabBar)
        .modifier(TerminalsProjectTitleMenu(projects: store.projects, selection: $filterProjectID))
        .toolbar {
            if showsPlusInBar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        showNewShell = true
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("New shell")
                    .accessibilityIdentifier("terminals.newShell")
                }
            }
        }
        .alert(startMessage ?? "", isPresented: Binding(get: { startMessage != nil }, set: { if !$0 { startMessage = nil } })) {
            if let operation = unresolved {
                Button("Forget request", role: .destructive) { store.forgetStart(operation) }
                Button("Cancel", role: .cancel) {}
            } else {
                Button("OK", role: .cancel) {}
            }
        } message: {
            if unresolved != nil {
                Text("Check Terminals on your Mac first. Forgetting this request won’t stop a running shell.")
            }
        }
        .onChange(of: store.projects) { _, projects in
            if !projects.contains(where: { $0.id == filterProjectID }) { filterProjectID = nil }
        }
        .sheet(isPresented: $showNewShell) {
            NewShellSheet(
                store: store,
                fixedTarget: filteredProject.map { .project($0, macName: store.macName) }
                    ?? (eligible.count == 1 ? .project(eligible[0], macName: store.macName) : nil),
                onStarted: { created in
                    showNewShell = false
                    openRoute(.terminalSession(id: created.id, direction: .fullWidth))
                }
            )
        }
        .task(id: store.app?.refreshTick) {
            await store.refresh()
            if !didApplyInitialFilter, let name = initialProjectName {
                let matches = store.projects.filter { $0.name.caseInsensitiveCompare(name) == .orderedSame }
                if matches.count == 1 { filterProjectID = matches.first?.id }
                didApplyInitialFilter = true
            }
            await store.observeList()
        }
    }

    private func checkStart(_ operation: String) {
        Task {
            guard !store.starting, store.pendingStart?.operation == operation else { return }
            unresolved = nil
            do {
                let session = try await store.reconcile()
                openRoute(.terminalSession(id: session.id, direction: .fullWidth))
            } catch is CancellationError { return }
            catch ShellStartError.failed { startMessage = "The shell didn’t start." }
            catch {
                if store.pendingStart?.operation == operation {
                    unresolved = operation
                    startMessage = "Couldn’t confirm the start."
                } else { startMessage = "Terminal unavailable" }
            }
        }
    }

    @ViewBuilder
    private func terminalEmptyState(title: String, actionTitle: String?, action: @escaping () -> Void) -> some View {
        VStack(spacing: 12) {
            Text(title)
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
                .multilineTextAlignment(.center)
            if let actionTitle {
                Button(action: action) {
                    Text(actionTitle)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(appearance.signalText)
                        .frame(minHeight: DesignTokens.targetTouch)
                        .padding(.horizontal, 16)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Task → Terminal list / task-specific empty state (design.md §2 & §3A).
struct TaskTerminalsView: View {
    @Bindable var store: PhoneTerminalStore
    let taskID: String
    let taskTitle: String
    let projectName: String
    let runNumber: Int
    let commitShort: String?
    let commitFull: String?
    let commitIsResult: Bool

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openRoute) private var openRoute
    @Environment(\.toolrollAppearance) private var appearance
    @State private var showNewShell = false

    private var matchingSessions: [InteractiveTerminalSession] {
        store.sessions(forTask: taskID).filter { $0.runNumber == runNumber }
    }

    private var emptyMessage: String {
        if taskTarget == nil && store.demoMode { return "No saved commit" }
        if store.projects.contains(where: { $0.name == projectName && store.startOnMac.contains($0.id) }) {
            return "Start this shell on Mac"
        }
        return "No terminal for run \(runNumber)"
    }

    private var taskTarget: NewShellTarget? {
        let matches = store.startProjects.filter { $0.name == projectName }
        guard matches.count == 1, let project = matches.first else { return nil }
        let short = commitShort ?? "", full = commitFull ?? ""
        guard !store.demoMode || !full.isEmpty else { return nil }
        return .task(
            macName: store.macName,
            project: project,
            taskID: taskID,
            taskTitle: taskTitle,
            runNumber: runNumber,
            commitShort: short,
            commitFull: full,
            commitIsResult: commitIsResult
        )
    }

    var body: some View {
        Group {
            if !store.loaded {
                ProgressView("Connecting…")
            } else if let failure = store.failure {
                VStack(spacing: 12) {
                    Text(failure)
                        .font(.headline)
                        .foregroundStyle(ToolrollTheme.ink)
                        .multilineTextAlignment(.center)
                    Button {
                        dismiss()
                    } label: {
                        Text("Back to task")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(appearance.signalText)
                            .frame(minHeight: DesignTokens.targetTouch)
                            .padding(.horizontal, 16)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.listUnreachable {
                VStack(spacing: 12) {
                    Text("Can’t reach \(store.macName)")
                        .font(.headline)
                        .foregroundStyle(ToolrollTheme.ink)
                        .multilineTextAlignment(.center)
                    Button {
                        Task { await store.refresh() }
                    } label: {
                        Text("Retry")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(appearance.signalText)
                            .frame(minHeight: DesignTokens.targetTouch)
                            .padding(.horizontal, 16)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if matchingSessions.isEmpty {
                VStack(spacing: 12) {
                    Text(emptyMessage)
                        .font(.headline)
                        .foregroundStyle(ToolrollTheme.ink)
                        .multilineTextAlignment(.center)
                    if taskTarget != nil {
                        Button {
                            showNewShell = true
                        } label: {
                            Text("New shell")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(appearance.signalText)
                                .frame(minHeight: DesignTokens.targetTouch)
                                .padding(.horizontal, 16)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    } else {
                        Button {
                            dismiss()
                        } label: {
                            Text("Back to task")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(appearance.signalText)
                                .frame(minHeight: DesignTokens.targetTouch)
                                .padding(.horizontal, 16)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    Section {
                        ForEach(matchingSessions) { session in
                            NavigationLink(value: Route.terminalSession(id: session.id, direction: .fullWidth)) {
                                TerminalSessionRow(session: session)
                            }
                            .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
                            .themedRowSurface()
                        }
                    } header: {
                        Text(projectName)
                            .textCase(nil)
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }
                .listStyle(.insetGrouped)
                .scrollContentBackground(.hidden)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .task(id: store.app?.refreshTick) { await store.refresh(); await store.observeList() }
        .navigationTitle("Terminal")
        .navigationBarTitleDisplayMode(.inline)
        .modifier(TerminalNavSubtitle(text: "Run \(runNumber)"))
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            if !matchingSessions.isEmpty, taskTarget != nil {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        showNewShell = true
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("New shell")
                }
            }
        }
        .sheet(isPresented: $showNewShell) {
            if let target = taskTarget {
                NewShellSheet(
                    store: store,
                    fixedTarget: target,
                    onStarted: { created in
                        showNewShell = false
                        openRoute(.terminalSession(id: created.id, direction: .fullWidth))
                    }
                )
            }
        }
    }
}

/// Plain two-line row: title (17 regular) + detail (13 secondary), no pills/dots/previews.
struct TerminalSessionRow: View {
    let session: InteractiveTerminalSession

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(session.title)
                .font(.body)
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
            Text(session.detailLine)
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
                .lineLimit(2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityValue(session.accessibilityOwnerSummary ?? "")
    }
}

/// Only attaches a project filter title menu when there are 2+ authorized projects, avoiding an empty chevron on iOS 26.
private struct TerminalsProjectTitleMenu: ViewModifier {
    let projects: [TerminalProjectOption]
    @Binding var selection: String?

    func body(content: Content) -> some View {
        if projects.count >= 2 {
            content.toolbarTitleMenu {
                Picker("Project", selection: $selection) {
                    Text("All projects").tag(String?.none)
                    ForEach(projects) { project in
                        Text(project.name).tag(String?.some(project.id))
                    }
                }
                .pickerStyle(.inline)
            }
        } else {
            content
        }
    }
}

/// Native iOS 26 inline navigation subtitle; keeps structural view identity stable when toggling nil (e.g. rotation).
struct TerminalNavSubtitle: ViewModifier {
    let text: String?

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.navigationSubtitle(Text(verbatim: text ?? ""))
        } else {
            content
        }
    }
}
