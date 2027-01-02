import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

/// Work → More → Terminals inset grouped list (design.md §3A).
struct TerminalsListView: View {
    @Bindable var store: PhoneTerminalStore
    let initialProjectName: String?

    @Environment(\.inThreadsTab) private var inThreadsTab
    @Environment(\.openRoute) private var openRoute
    @Environment(\.toolrollAppearance) private var appearance
    @State private var filterProjectID: String?
    @State private var didApplyInitialFilter = false
    @State private var editingAccess = false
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
                TerminalListSkeleton(count: 3)
            } else if let pending = store.pendingStart, !hasSessions {
                terminalEmptyState(title: "Shell start unconfirmed", actionTitle: "Check start") {
                    checkStart(pending.operation)
                }
                .disabled(store.starting)
            } else if let failure = store.failure {
                terminalEmptyState(title: failure, actionTitle: "Retry") { Task { await store.refresh() } }
            } else if store.listUnreachable {
                terminalEmptyState(
                    title: "Can’t reach \(store.macName)",
                    actionTitle: "Retry"
                ) {
                    if store.demoMode { store.listState = .empty } else { Task { await store.refresh() } }
                }
            } else if store.listState == .off {
                TerminalAccessOff(editing: $editingAccess)
            } else if !hasSessions {
                terminalEmptyState(
                    title: needsLocalStart ? "Start this shell on Mac" : "No open terminals",
                    actionTitle: eligible.isEmpty ? "Refresh" : "New shell"
                ) {
                    if eligible.isEmpty { Task { await store.refresh() } }
                    else { showNewShell = true }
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
                                Button {
                                    openRoute(.terminalSession(id: session.id, direction: .fullWidth))
                                } label: {
                                    TerminalSessionRow(session: session).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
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
                .listGutter()
                .scrollContentBackground(.hidden)
                .refreshable {
                    await store.refresh()
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .phoneTitle("Terminals", opensMenu: store.projects.count >= 2)
        .navigationBarTitleDisplayMode(.inline)
        .modifier(TerminalNavSubtitle(text: store.showsMacSubtitle ? store.macName : nil))
        .modifier(TerminalAccessSheet(store: store, editing: $editingAccess))
        .toolbar(inThreadsTab ? .visible : .hidden, for: .tabBar)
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
                Button("Refresh terminals") { Task { await store.refresh() } }
                Button("Forget request", role: .destructive) { store.forgetStart(operation) }
                Button("Cancel", role: .cancel) {}
            } else {
                Button("OK", role: .cancel) {}
            }
        } message: {
            if unresolved != nil {
                Text("Check for a running shell first. Forgetting the request won’t stop it.")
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
                        .foregroundStyle(appearance.tintText)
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
    @Environment(\.inThreadsTab) private var inThreadsTab
    @Environment(\.openRoute) private var openRoute
    @Environment(\.toolrollAppearance) private var appearance
    @State private var editingAccess = false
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
                TerminalListSkeleton(count: 2)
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
                            .foregroundStyle(appearance.tintText)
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
                            .foregroundStyle(appearance.tintText)
                            .frame(minHeight: DesignTokens.targetTouch)
                            .padding(.horizontal, 16)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if store.listState == .off {
                TerminalAccessOff(editing: $editingAccess)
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
                                .foregroundStyle(appearance.tintText)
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
                                .foregroundStyle(appearance.tintText)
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
                            Button {
                                openRoute(.terminalSession(id: session.id, direction: .fullWidth))
                            } label: {
                                TerminalSessionRow(session: session).contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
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
                .listGutter()
                .scrollContentBackground(.hidden)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .task(id: store.app?.refreshTick) { await store.refresh(); await store.observeList() }
        .phoneTitle("Terminal")
        .navigationBarTitleDisplayMode(.inline)
        .modifier(TerminalNavSubtitle(text: "Run \(runNumber)"))
        .modifier(TerminalAccessSheet(store: store, editing: $editingAccess))
        .toolbar(inThreadsTab ? .visible : .hidden, for: .tabBar)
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

/// Polished themed terminal session row with live status tile and concise metadata.
struct TerminalSessionRow: View {
    let session: InteractiveTerminalSession

    private var statusColor: Color {
        switch session.connectionState {
        case .ended, .inputLocked:
            return ToolrollTheme.muted
        case .inputStopped:
            return DesignTokens.statusFailed
        case .connecting, .reconnecting:
            return DesignTokens.statusWorking
        case .connected:
            if session.owner.isThisDevice { return DesignTokens.statusDone }
            if session.owner.isAnotherDevice { return ToolrollTheme.muted }
            return DesignTokens.statusWorking
        }
    }

    private var statusBadge: String? {
        switch session.connectionState {
        case .ended:
            return "Ended"
        case .inputStopped:
            return "Input stopped"
        case .inputLocked:
            return "Locked"
        case .connecting, .reconnecting:
            return "Syncing"
        case .connected:
            if session.owner.isThisDevice { return "Control" }
            if session.owner.isAnotherDevice { return "In use" }
            return "Live"
        }
    }

    var body: some View {
        HStack(alignment: .center, spacing: DesignTokens.spaceMd) {
            ZStack {
                RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous)
                    .fill(ToolrollTheme.raised)
                    .frame(width: 32, height: 32)
                Image(systemName: "terminal.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(statusColor)
            }
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(session.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    if let statusBadge {
                        Text(statusBadge)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(statusColor)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(ToolrollTheme.raised, in: Capsule())
                    }
                }
                Text(session.detailLine)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .lineLimit(2)
            }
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

private struct TerminalAccessOff: View {
    @Binding var editing: Bool

    var body: some View {
        ContentUnavailableView {
            Label("Terminal access is off", systemImage: "terminal")
        } actions: {
            Button("Change access") { editing = true }
                .frame(minHeight: DesignTokens.targetTouch)
                .buttonStyle(.borderedProminent)
        }
    }
}

private struct TerminalAccessSheet: ViewModifier {
    let store: PhoneTerminalStore
    @Binding var editing: Bool

    func body(content: Content) -> some View {
        content
            .onChange(of: store.app?.chatScope) { _, _ in editing = false }
            .sheet(isPresented: $editing) {
                NavigationStack {
                    TerminalAccessView(store: store)
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("Cancel") { editing = false }
                            }
                        }
                }
                .themedSheetBackground()
            }
    }
}

struct TerminalAccessView: View {
    let store: PhoneTerminalStore
    @Environment(\.dismiss) private var dismiss
    @State private var current: TerminalSettings?
    @State private var draft: TerminalSettings.Edit?
    @State private var saveTask: Task<Void, Never>?
    @State private var issue: String?
    @State private var needsSetup = false
    @State private var showSetup = false
    @State private var reload = UUID()
    @State private var loadFailed = false

    var body: some View {
        Group {
            if let current, let edit = Binding($draft) {
                Form {
                    if let issue {
                        Section {
                            Text(issue)
                            if needsSetup {
                                Button("Set up passkey") { showSetup = true }
                            }
                        }
                        .themedRowSurface()
                    }
                    permissions(current, edit)
                }
                .themedGroupedSurface()
                .onChange(of: edit.wrappedValue) { _, _ in clearIssue() }
                .disabled(saveTask != nil)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") { save(edit.wrappedValue) }
                            .disabled(saveTask != nil || edit.wrappedValue == current.draft || !current.accepts(edit.wrappedValue))
                            .accessibilityIdentifier("terminals.access.save")
                    }
                }
            } else if loadFailed {
                ContentUnavailableView {
                    Label("Couldn’t load terminal access", systemImage: "terminal")
                } description: {
                    if let issue { Text(issue) }
                } actions: {
                    Button("Retry") { reload = UUID() }
                }
            } else {
                ProgressView("Loading access…")
            }
        }
        .phoneTitle("Terminals")
        .task(id: reload) {
            loadFailed = false
            do {
                let settings = try await store.readAccess()
                try Task.checkCancellation()
                draft = settings.draft
                current = settings
            } catch {
                if !Task.isCancelled { loadFailed = true }
            }
            if issue != nil, !Task.isCancelled { await store.refresh() }
        }
        .onDisappear { saveTask?.cancel() }
        .sheet(isPresented: $showSetup, onDismiss: clearIssue) {
            if let app = store.app { SettingsView(appState: app, terminalSetup: true) }
        }
    }

    @ViewBuilder
    private func permissions(_ settings: TerminalSettings, _ edit: Binding<TerminalSettings.Edit>) -> some View {
        let value = edit.wrappedValue
        let exceptions = settings.projects.filter { (value.exceptions[$0.id] ?? $0.choice) != .inherit }
        Section {
            Picker("Access", selection: Binding(get: { value.level }, set: { choice in
                edit.wrappedValue.level = choice
                if choice == .off { edit.wrappedValue.relay = "" }
            })) {
                ForEach(TerminalSettings.Choice.allCases.filter { $0 != .inherit }, id: \.self) { choice in
                    Text(choice.label).tag(choice)
                }
            }
            .pickerStyle(.inline)
            .labelsHidden()
        } header: {
            Text("All projects on \(store.macName), including new ones").textCase(nil)
        } footer: {
            if value.level == .control || exceptions.contains(where: { (value.exceptions[$0.id] ?? $0.choice) == .control }) {
                Text("This phone can run commands on \(store.macName) as you, including outside project folders. Taking control requires a passkey each time.")
            } else if value.level == .watch || exceptions.contains(where: { (value.exceptions[$0.id] ?? $0.choice) == .watch }) {
                Text("Terminal output can include secrets.")
            }
        }
        .themedRowSurface()

        if let relay = settings.approvedRelay, value.level != .off {
            Section {
                Toggle("Use away from home", isOn: Binding(
                    get: { value.relay == relay }, set: { edit.wrappedValue.relay = $0 ? relay : "" }
                ))
            } footer: {
                Text("Applies to all allowed projects via \(relay).")
            }
            .themedRowSurface()
        }

        if !settings.projects.isEmpty {
            Section {
                ForEach(exceptions) { project in
                    projectPicker(project, edit)
                }
                if exceptions.count < settings.projects.count {
                    DisclosureGroup("Add exception") {
                        ForEach(settings.projects.filter { !exceptions.contains($0) }) { project in
                            projectPicker(project, edit)
                        }
                    }
                }
            } header: {
                Text("Project exceptions")
            }
            .themedRowSurface()
        }
    }

    private func projectPicker(_ project: TerminalSettings.Project, _ edit: Binding<TerminalSettings.Edit>) -> some View {
        let value = edit.wrappedValue
        let choice = value.exceptions[project.id] ?? project.choice
        return Picker(selection: Binding(get: { choice }, set: { next in
            edit.wrappedValue.exceptions[project.id] = next == project.choice ? nil : next
        })) {
            ForEach(TerminalSettings.Choice.allCases, id: \.self) { item in Text(item.label).tag(item) }
        } label: {
            VStack(alignment: .leading) {
                Text(project.name).fixedSize(horizontal: false, vertical: true)
                if value.level == .off, choice != .off, choice != .inherit {
                    Text(project.choice != .inherit && project.away ? "Also away from home" : "Same network only")
                        .font(DesignTokens.typeFootnote)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private func clearIssue() {
        issue = nil
        needsSetup = false
    }

    private func save(_ edit: TerminalSettings.Edit) {
        guard saveTask == nil else { return }
        clearIssue()
        saveTask = Task {
            defer { saveTask = nil }
            do {
                try await store.saveAccess(edit)
                try Task.checkCancellation()
                dismiss()
            } catch {
                guard !Task.isCancelled else { return }
                let code = (error as? CompanionRPCError)?.code
                needsSetup = code == "passkey_required"
                switch code {
                case "passkey_required": issue = "Set up a passkey to allow more access."
                case "passkey_failed": issue = "Couldn’t verify your passkey."
                case "not_found": issue = "Terminal access changed. Review the new settings."
                case _ where error is CancellationError: issue = "Change cancelled."
                default: issue = (error as? ApprovalLocalRefusal)?.message ?? "Couldn’t confirm the change."
                }
                current = nil
                reload = UUID()
            }
        }
    }
}
