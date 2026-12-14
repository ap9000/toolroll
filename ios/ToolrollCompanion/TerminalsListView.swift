import SwiftUI
import ToolrollSharedUI

/// Work → More → Terminals inset grouped list (design.md §3A).
struct TerminalsListView: View {
    @Bindable var store: DemoTerminalStore
    let initialProjectName: String?

    @Environment(\.openRoute) private var openRoute
    @Environment(\.toolrollAppearance) private var appearance
    @State private var filterProjectID: String?
    @State private var didApplyInitialFilter = false
    @State private var showNewShell = false

    private var groups: [(project: String, projectID: String, sessions: [InteractiveTerminalSession])] {
        store.groupedSessions(projectID: filterProjectID)
    }

    private var filteredProject: TerminalProjectOption? {
        guard let filterProjectID else { return nil }
        return store.projects.first(where: { $0.id == filterProjectID })
    }

    private var hasSessions: Bool {
        !groups.isEmpty
    }

    private var showsPlusInBar: Bool {
        !store.listUnreachable && hasSessions && !store.projects.isEmpty
    }

    var body: some View {
        Group {
            if store.listUnreachable {
                terminalEmptyState(
                    title: "Can’t reach \(store.macName)",
                    actionTitle: "Retry"
                ) {
                    store.listUnreachable = false
                }
            } else if !hasSessions {
                terminalEmptyState(
                    title: "No open terminals",
                    actionTitle: store.projects.isEmpty ? nil : "New shell"
                ) {
                    showNewShell = true
                }
            } else {
                List {
                    ForEach(groups, id: \.projectID) { group in
                        Section {
                            ForEach(group.sessions) { session in
                                NavigationLink(value: Route.terminalSession(id: session.id, direction: .fullWidth)) {
                                    TerminalSessionRow(session: session)
                                }
                                .listRowInsets(EdgeInsets(top: 10, leading: 16, bottom: 10, trailing: 16))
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
                    // Demo refresh preserves live state cleanly.
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .navigationTitle("Terminals")
        .navigationBarTitleDisplayMode(.inline)
        .modifier(TerminalNavSubtitle(text: store.showsMacSubtitle ? store.macName : nil))
        .toolbar(.hidden, for: .tabBar)
        .toolbarTitleMenu {
            if store.projects.count >= 2 {
                Picker("Project", selection: $filterProjectID) {
                    Text("All projects").tag(String?.none)
                    ForEach(store.projects) { project in
                        Text(project.name).tag(String?.some(project.id))
                    }
                }
                .pickerStyle(.inline)
            }
        }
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
        .sheet(isPresented: $showNewShell) {
            NewShellSheet(
                store: store,
                fixedTarget: filteredProject.map { .project($0, macName: store.macName) }
                    ?? (store.projects.count == 1 ? .project(store.projects[0], macName: store.macName) : nil),
                onStarted: { created in
                    showNewShell = false
                    openRoute(.terminalSession(id: created.id, direction: .fullWidth))
                }
            )
        }
        .onAppear {
            guard !didApplyInitialFilter else { return }
            didApplyInitialFilter = true
            if let name = initialProjectName,
               let match = store.projects.first(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) {
                filterProjectID = match.id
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
    @Bindable var store: DemoTerminalStore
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
        store.sessions(forTask: taskID)
    }

    private var taskTarget: NewShellTarget? {
        guard let commitShort, let commitFull else { return nil }
        let project = store.project(named: projectName)
        return .task(
            macName: store.macName,
            project: project,
            taskID: taskID,
            taskTitle: taskTitle,
            runNumber: runNumber,
            commitShort: commitShort,
            commitFull: commitFull,
            commitIsResult: commitIsResult
        )
    }

    var body: some View {
        Group {
            if matchingSessions.isEmpty {
                VStack(spacing: 12) {
                    Text(taskTarget == nil ? "No saved commit" : "No terminal for run \(runNumber)")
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
                .lineLimit(1)
            Text(session.detailLine)
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityValue(session.accessibilityOwnerSummary ?? "")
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
