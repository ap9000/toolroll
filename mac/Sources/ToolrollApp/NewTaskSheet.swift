import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

@MainActor @Observable
final class NewTaskDraft {
    var title = ComposerDraft()
    var details = ""
    var project = ""
    var planFirst = true
    var workflows = TaskWorkflowSelection()
    var prefill: ReferenceWritableKeyPath<AccountChats, ComposerDraft>?
    var origin: (path: ReferenceWritableKeyPath<AccountChats, ComposerDraft>, version: UUID, title: String)?

    func reset(project: String = "", preset: String? = nil) {
        title = ComposerDraft()
        origin = nil
        details = ""
        self.project = project
        planFirst = true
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

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("New task")
                .font(DesignTokens.typeTitle2)
                .foregroundStyle(ToolrollPalette.ink)
                .accessibilityAddTraits(.isHeader)

            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("What should Toolroll work on?")
                        .font(DesignTokens.typeFootnote.weight(.medium))
                        .foregroundStyle(ToolrollPalette.muted)
                    TextField("e.g. Add keyboard navigation to diff hunks", text: $form.title.text)
                        .accessibilityLabel("Task title")
                        .focused($titleFocused)
                        .toolrollField()
                        .font(DesignTokens.typeBody)
                        .onSubmit { submit() }
                }

                if !store.taskSource.projects.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Project")
                            .font(DesignTokens.typeFootnote.weight(.medium))
                            .foregroundStyle(ToolrollPalette.muted)
                        Picker("Project", selection: $form.project) {
                            ForEach(store.taskSource.projects, id: \.id) { proj in
                                Text(proj.name).tag(proj.id)
                            }
                        }
                        .labelsHidden()
                        .accessibilityLabel("Project")
                        .pickerStyle(.menu)
                    }
                }

                if !form.project.isEmpty {
                    TaskWorkflowField(form.workflows, project: form.project, source: store.taskSource,
                                      customize: canCustomize ? { customizing = $0 } : nil)
                }

                VStack(alignment: .leading, spacing: 4) {
                    Text("Details (optional)")
                        .font(DesignTokens.typeFootnote.weight(.medium))
                        .foregroundStyle(ToolrollPalette.muted)
                    TextEditor(text: $form.details)
                        .font(DesignTokens.typeCallout)
                        .scrollContentBackground(.hidden)
                        .padding(6)
                        .frame(height: 90)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                        .accessibilityLabel("Details")
                }

                if preset == nil && ready && !form.workflows.requiresWorkflow {
                    HStack(spacing: 8) {
                        Toggle("Plan first", isOn: $form.planFirst)
                            .toggleStyle(.checkbox)
                            .font(DesignTokens.typeCallout)
                            .foregroundStyle(ToolrollPalette.ink)
                        if form.planFirst {
                            Text("Nothing is built until you approve its plan.")
                                .font(DesignTokens.typeFootnote)
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        Spacer()
                    }
                }
            }
            .disabled(form.title.isSending)

            if let problem = form.title.problem {
                Text(verbatim: problem)
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
                if !form.project.isEmpty, problem.localizedCaseInsensitiveContains("workflow changed") {
                    Button("Reload workflows") { Task { await loadPresets() } }
                }
            }

            HStack {
                Spacer()
                Button(form.title.isSending ? "Close" : "Cancel") {
                    if !form.title.isSending { form.reset() }
                    store.isNewTaskSheetOpen = false
                    dismiss()
                }
                .buttonStyle(KitButtonStyle(.ghost))
                .keyboardShortcut(.cancelAction)

                Button(form.title.isSending ? (preset == nil ? "Filing…" : "Starting…") : form.title.problem != nil ? "Retry" : preset == nil ? "File task" : "Start") {
                    submit()
                }
                .buttonStyle(KitButtonStyle(.primary))
                .keyboardShortcut(.return, modifiers: [.command])
                .sendSetupMenu { submit(setup: $0) }
                .disabled(!ready || form.title.isEmpty || form.title.isSending)
            }
        }
        .padding(20)
        .frame(width: 520)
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
        guard ready else { return }
        let trimmed = form.details.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = form.title.text
        let pick = setup ?? form.title.retrySetup ?? (form.workflows.requiresWorkflow ? .automatic : nil)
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
