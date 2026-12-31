import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

enum NewTaskRunMode: String, CaseIterable, Identifiable {
    case auto
    case crew
    case drafted
    case both
    case thread

    var id: String { rawValue }

    var label: String {
        switch self {
        case .auto: "Auto"
        case .crew: "Swarm"
        case .drafted: "Drafted plan"
        case .both: "Swarm + Plan"
        case .thread: "Direct thread"
        }
    }

    var icon: String {
        switch self {
        case .auto: "sparkles"
        case .crew: "person.3"
        case .drafted: "list.bullet.indent"
        case .both: "point.3.connected.trianglepath.dotted"
        case .thread: "bubble.left.and.text.bubble.right"
        }
    }

    var summary: String {
        switch self {
        case .auto: "Lead picks the right setup, or runs the workflow you choose below."
        case .crew: "Multiple agents collaborate and share notes as a swarm."
        case .drafted: "Drafts step-by-step work for you to review and approve."
        case .both: "Drafted steps you approve, run as a collaborating swarm."
        case .thread: "Starts a regular chat thread in this project right away."
        }
    }

    var sendSetup: SendSetup? {
        switch self {
        case .auto: nil
        case .crew: .crew
        case .drafted: .drafted
        case .both: .both
        case .thread: nil
        }
    }
}

@MainActor @Observable
final class NewTaskDraft {
    var title = ComposerDraft()
    var details = ""
    var project = ""
    var planFirst = true
    var runMode: NewTaskRunMode = .auto
    var workflows = TaskWorkflowSelection()
    var prefill: ReferenceWritableKeyPath<AccountChats, ComposerDraft>?
    var origin: (path: ReferenceWritableKeyPath<AccountChats, ComposerDraft>, version: UUID, title: String)?

    func reset(project: String = "", preset: String? = nil) {
        title = ComposerDraft()
        origin = nil
        details = ""
        self.project = project
        planFirst = true
        runMode = .auto
        workflows = TaskWorkflowSelection(preset)
    }
}

public struct NewTaskSheet: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.dismiss) private var dismiss

    @Bindable private var form: NewTaskDraft
    private let initialPreset: String?
    @State private var customizing: WorkflowPresetSummary?
    @FocusState private var titleFocused: Bool

    public init(store: WorkbenchStore, preset: String? = nil) {
        self.store = store
        self.form = store.chats.newTask
        self.initialPreset = preset
    }

    private var selectedProjectName: String {
        store.taskSource.projects.first(where: { $0.id == form.project })?.name ?? "Project"
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                if !store.taskSource.projects.isEmpty {
                    Menu {
                        ForEach(store.taskSource.projects, id: \.id) { proj in
                            Button {
                                form.project = proj.id
                            } label: {
                                if proj.id == form.project {
                                    Label(proj.name, systemImage: "checkmark")
                                } else {
                                    Text(proj.name)
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "folder")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(ToolrollPalette.muted)
                            Text(selectedProjectName)
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(ToolrollPalette.ink)
                                .lineLimit(1)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        .padding(.horizontal, 9)
                        .frame(minHeight: 28)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous)
                                .strokeBorder(ToolrollPalette.line.opacity(0.55), lineWidth: 0.75)
                        }
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .accessibilityLabel("Project")
                    .accessibilityValue(selectedProjectName)

                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted.opacity(0.65))
                        .accessibilityHidden(true)
                }

                Text("New task")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)
                    .accessibilityAddTraits(.isHeader)

                Spacer(minLength: 8)

                Button {
                    if !form.title.isSending { form.reset() }
                    store.isNewTaskSheetOpen = false
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                        .frame(width: 26, height: 26)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .toolrollHoverSurface(cornerRadius: 13, isSelected: false)
                .accessibilityLabel("Close")
                .help("Close (Esc)")
            }
            .padding(.horizontal, 20)
            .padding(.top, 14)
            .padding(.bottom, 12)

            HairlineDivider()

            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 6) {
                    TextField("What should Toolroll work on?", text: $form.title.text)
                        .textFieldStyle(.plain)
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                        .accessibilityLabel("Task title")
                        .focused($titleFocused)
                        .onSubmit { submit() }

                    ZStack(alignment: .topLeading) {
                        if form.details.isEmpty {
                            Text("Add details, constraints, or paste a link…")
                                .font(.system(size: 13))
                                .foregroundStyle(ToolrollPalette.muted.opacity(0.75))
                                .padding(.top, 5)
                                .padding(.leading, 4)
                                .allowsHitTesting(false)
                        }
                        TextEditor(text: $form.details)
                            .font(.system(size: 13))
                            .foregroundStyle(ToolrollPalette.ink)
                            .scrollContentBackground(.hidden)
                            .frame(minHeight: 74, maxHeight: 110)
                            .accessibilityLabel("Details")
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 16)

                HairlineDivider()
                    .padding(.horizontal, 20)

                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Text("How it runs")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                            .accessibilityAddTraits(.isHeader)
                        Spacer(minLength: 8)
                        Text(form.runMode.summary)
                            .font(.system(size: 11.5))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(NewTaskRunMode.allCases) { mode in
                                let selected = form.runMode == mode
                                Button {
                                    form.runMode = mode
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: mode.icon)
                                            .font(.system(size: 11, weight: .medium))
                                            .foregroundStyle(selected ? ToolrollPalette.tint : ToolrollPalette.muted)
                                        Text(mode.label)
                                            .font(.system(size: 12, weight: selected ? .semibold : .medium))
                                            .foregroundStyle(selected ? ToolrollPalette.ink : ToolrollPalette.muted)
                                            .lineLimit(1)
                                    }
                                    .padding(.horizontal, 10)
                                    .frame(minHeight: DesignTokens.targetDesktop)
                                    .background(
                                        selected ? ToolrollPalette.tint.opacity(0.14) : ToolrollPalette.field,
                                        in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                                    )
                                    .overlay {
                                        RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                                            .strokeBorder(
                                                selected ? ToolrollPalette.tint.opacity(0.55) : ToolrollPalette.line.opacity(0.45),
                                                lineWidth: selected ? 1 : 0.75
                                            )
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("newTask.mode." + mode.rawValue)
                                .accessibilityLabel("\(mode.label). \(mode.summary)")
                                .accessibilityAddTraits(selected ? .isSelected : [])
                            }
                        }
                    }

                    if form.runMode == .thread {
                        HStack(spacing: 8) {
                            ProviderBrandGlyph(provider: store.defaultChatProvider.rawValue, size: 18)
                            Text("Starts a direct chat with \(store.defaultChatProvider.displayName) · \(store.directChatModelLabel(provider: store.defaultChatProvider, modelId: store.defaultChatModelId))")
                                .font(.system(size: 12))
                                .foregroundStyle(ToolrollPalette.muted)
                                .lineLimit(1)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                                .strokeBorder(ToolrollPalette.line.opacity(0.4), lineWidth: 0.75)
                        }
                    } else if !form.project.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("Workflow")
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.muted)
                            TaskWorkflowField(form.workflows, project: form.project, source: store.taskSource,
                                              customize: canCustomize ? { customizing = $0 } : nil)
                        }
                        .padding(.top, 2)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 16)
            }
            .disabled(form.title.isSending)

            if let problem = form.title.problem {
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: problem)
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.danger)
                        .fixedSize(horizontal: false, vertical: true)
                    if !form.project.isEmpty, problem.localizedCaseInsensitiveContains("workflow changed") {
                        Button("Reload workflows") { Task { await loadPresets() } }
                            .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    }
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 12)
            }

            HairlineDivider()

            HStack(spacing: 10) {
                Text(footerHint)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(1)
                    .truncationMode(.tail)

                Spacer(minLength: 8)

                Button(form.title.isSending ? "Close" : "Cancel") {
                    if !form.title.isSending { form.reset() }
                    store.isNewTaskSheetOpen = false
                    dismiss()
                }
                .buttonStyle(KitButtonStyle(.ghost))
                .keyboardShortcut(.cancelAction)

                Button(submitButtonLabel) {
                    submit()
                }
                .buttonStyle(KitButtonStyle(.primary))
                .keyboardShortcut(.return, modifiers: [.command])
                .disabled(submitDisabled)
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 12)
            .background(ToolrollPalette.paper.opacity(0.65))
        }
        .frame(width: 540)
        .workspaceBackground()
        .onAppear {
            if form.title.delivered || (!form.title.isSending && form.title.isEmpty && form.details.isEmpty) {
                let current = store.selectedProject ?? store.activeProject
                let choices = store.taskSource.projects
                let project = choices.first { $0.id == current || $0.name == current }?.id ?? choices.first?.id ?? ""
                form.reset(project: project, preset: initialPreset)
                if let source = form.prefill, !project.isEmpty {
                    let original = store.chats[keyPath: source]
                    if !original.isEmpty, !original.isSending, !original.isQueued, !original.heldKey, original.attachments.isEmpty {
                        form.title.text = original.text
                        form.origin = (source, original.version, original.text)
                    }
                }
            }
            form.prefill = nil
            titleFocused = true
        }
        .onChange(of: form.title.delivered) {
            if form.title.delivered { dismiss() }
        }
        .task(id: form.project) { [project = form.project] in
            if project == form.project { await loadPresets() }
        }
        .sheet(item: $customizing, onDismiss: { Task { await loadPresets() } }) { preset in
            MacWorkflowSheet(store: store, project: form.project, workflowID: preset.workflow ?? preset.templateId)
        }
    }

    private var submitDisabled: Bool {
        if form.title.isEmpty || form.title.isSending { return true }
        if form.runMode == .thread { return false }
        return !ready
    }

    private var submitButtonLabel: String {
        if form.title.isSending {
            if form.runMode == .thread { return "Opening…" }
            return preset == nil ? "Creating…" : "Starting…"
        }
        if form.title.problem != nil { return "Retry" }
        if form.runMode == .thread { return "Start thread" }
        if preset != nil { return "Start" }
        switch form.runMode {
        case .auto: return "Create task"
        case .crew: return "Start swarm"
        case .drafted: return "Draft plan"
        case .both: return "Start swarm plan"
        case .thread: return "Start thread"
        }
    }

    private var footerHint: String {
        if form.runMode == .thread { return "⌘↵ to open direct chat" }
        if let preset { return "Runs \(preset.name) · ⌘↵" }
        switch form.runMode {
        case .auto: return "Plans before building · ⌘↵"
        case .crew: return "Swarm enabled · ⌘↵"
        case .drafted: return "Review steps before running · ⌘↵"
        case .both: return "Drafted steps + swarm · ⌘↵"
        case .thread: return "⌘↵ to open direct chat"
        }
    }

    private var ready: Bool {
        if form.project.isEmpty { return store.taskSource.projects.isEmpty && initialPreset == nil }
        return form.workflows.ready(form.project)
    }

    private var preset: WorkflowPresetSummary? {
        form.workflows.ready(form.project) ? form.workflows.preset : nil
    }

    private var canCustomize: Bool { ready && (store.activeProfile.isDemo || store.hasFullLocalSession) }

    private func loadPresets() async {
        guard form === store.chats.newTask, !form.project.isEmpty else { return }
        await form.workflows.load(store.taskSource, project: form.project)
    }

    private func submit(setup: SendSetup? = nil) {
        guard !form.title.isSending, form === store.chats.newTask else { return }
        let projects = store.taskSource.projects
        guard form.project.isEmpty ? projects.isEmpty : projects.contains(where: { $0.id == form.project }) else {
            form.title.fail("Choose an available project.")
            return
        }
        let trimmed = form.details.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = form.title.text

        if form.runMode == .thread {
            let prompt = trimmed.isEmpty ? title : "\(title)\n\n\(trimmed)"
            let projectName = projects.first(where: { $0.id == form.project })?.name ?? (form.project.isEmpty ? nil : form.project)
            let sender = store.sender
            guard let sent = form.title.begin(destination: store.chatDestination(projectName)) else { return }
            Task { [form, chats = store.chats] in
                let outcome = await store.startChatThread(prompt: prompt, project: projectName, requestID: sent.key, from: sender)
                form.title.finish(sent, outcome)
                guard form.title.delivered else { return }
                store.isNewTaskSheetOpen = false
                if let origin = form.origin, origin.title == title, chats[keyPath: origin.path].version == origin.version {
                    chats[keyPath: origin.path].text = ""
                    form.origin = nil
                }
            }
            return
        }

        guard ready else { return }
        let pick = setup ?? form.runMode.sendSetup ?? form.title.retrySetup ?? (form.workflows.requiresWorkflow ? .automatic : nil)
        guard let sent = store.submitTaskDraft($form.title, project: form.project.isEmpty ? nil : form.project,
                                               planFirst: form.planFirst && preset == nil && !form.workflows.requiresWorkflow,
                                               details: trimmed, preset: preset, setup: pick) else { return }
        Task { [form, chats = store.chats] in
            await sent.value
            guard form.title.delivered, let origin = form.origin, origin.title == title,
                  chats[keyPath: origin.path].version == origin.version else { return }
            chats[keyPath: origin.path].text = ""
            form.origin = nil
        }
    }
}

extension WorkbenchStore {
    var taskSource: TaskWorkflowSource {
        if activeProfile.isDemo {
            let names = Set(allProjects + ["api-gateway", "toolroll", "web-console"]).sorted()
            return .demo(names.map { ($0, $0) })
        }
        let known = projectsRead?.projects ?? []
        let projects = known.map { project in
            (project.path, known.filter { $0.name == project.name }.count > 1 ? project.path : project.name)
        }
        let items = projects.isEmpty ? allProjects.map { (resolvedProjectPath(for: $0) ?? $0, $0) } : projects
        let account = accountMark
        return TaskWorkflowSource(projects: items, read: { [client] project, before in
            guard self.accountMark == account, let client else { throw CancellationError() }
            guard self.isLocalSession else { return WorkflowPresetsResponse(presets: []) }
            let result = try await client.workflowPresets(project: project, before: before)
            guard self.accountMark == account else { throw CancellationError() }
            return result
        }, save: { [client] change, password in
            guard let client, await client.canConfirmWorkflow, self.client === client,
                  self.accountMark == account, self.hasFullLocalSession else { throw CancellationError() }
            var body: [String: Any] = ["all": change.all, "starts": change.starts]
            if let setups = change.setups { body["setups"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(setups)) }
            let data = try JSONSerialization.data(withJSONObject: body)
            let json = String(decoding: data, as: UTF8.self)
            do {
                _ = try await client.updateModels(digest: change.digest, fields: ["scope": change.project, "new-task": json], password: password)
            } catch ToolrollClientError.passwordRequired { throw TaskSettingsError.password }
        })
    }
}
