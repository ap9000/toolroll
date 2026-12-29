import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

public struct NewTaskSheet: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.dismiss) private var dismiss

    @State private var draft = ComposerDraft()
    @State private var details: String = ""
    @State private var project: String = ""
    @State private var planFirst: Bool = true
    @State private var workflows: TaskWorkflowSelection
    @State private var customizing: WorkflowPresetSummary?
    @FocusState private var titleFocused: Bool

    public init(store: WorkbenchStore, preset: String? = nil) {
        self.store = store
        _workflows = State(initialValue: TaskWorkflowSelection(preset))
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("New task")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .accessibilityAddTraits(.isHeader)

            VStack(alignment: .leading, spacing: 4) {
                Text("What should Toolroll work on?")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)
                TextField("e.g. Add keyboard navigation to diff hunks", text: $draft.text)
                    .textFieldStyle(.plain)
                    .font(.system(size: 13))
                    .foregroundStyle(ToolrollPalette.ink)
                    .focused($titleFocused)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 8)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .onSubmit { submit() }
            }

            if !store.taskSource.projects.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Project")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                    Picker("", selection: $project) {
                        ForEach(store.taskSource.projects, id: \.id) { proj in
                            Text(proj.name).tag(proj.id)
                        }
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Details (optional)")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)
                TextEditor(text: $details)
                    .font(.system(size: 12.5))
                    .scrollContentBackground(.hidden)
                    .padding(6)
                    .frame(height: 90)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if !project.isEmpty {
                TaskWorkflowField(workflows, project: project, source: store.taskSource,
                                  customize: canCustomize ? { customizing = $0 } : nil)
            }

            if preset == nil && ready {
                HStack(spacing: 8) {
                    Toggle("Plan first", isOn: $planFirst)
                        .toggleStyle(.checkbox)
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.ink)
                    if planFirst {
                        Text("Nothing is built until you approve its plan.")
                            .font(.system(size: 11.5))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    Spacer()
                }
            }

            if let problem = draft.problem {
                Text(verbatim: problem).font(.callout).foregroundStyle(ToolrollPalette.danger)
                if !project.isEmpty, problem.localizedCaseInsensitiveContains("workflow changed") { Button("Reload workflows") { Task { await loadPresets() } } }
            }

            HStack {
                Spacer()
                Button("Cancel") {
                    store.isNewTaskSheetOpen = false
                    dismiss()
                }
                .buttonStyle(KitButtonStyle(.ghost))

                Button(draft.isSending ? (preset == nil ? "Filing…" : "Starting…") : draft.problem != nil ? "Retry" : preset == nil ? "File task" : "Start workflow") {
                    submit()
                }
                .buttonStyle(KitButtonStyle(.primary))
                .disabled(!ready || draft.isEmpty || draft.isSending)
            }
        }
        .disabled(draft.isSending)
        .padding(20)
        .frame(width: 520)
        .background(ToolrollPalette.paper)
        .onAppear {
            let choices = store.taskSource.projects
            if project.isEmpty {
                let current = store.selectedProject ?? store.activeProject
                project = choices.first { $0.id == current || $0.name == current }?.id ?? choices.first?.id ?? ""
            }
            titleFocused = true
        }
        .task(id: project) { await loadPresets() }
        .sheet(item: $customizing, onDismiss: { Task { await loadPresets() } }) { preset in
            MacWorkflowSheet(store: store, project: project, workflowID: preset.workflow ?? preset.templateId)
        }
    }

    private var ready: Bool { project.isEmpty ? store.taskSource.projects.isEmpty : workflows.ready(project) }
    private var preset: WorkflowPresetSummary? { project.isEmpty ? nil : workflows.preset }
    private var canCustomize: Bool { ready && (store.activeProfile.isDemo || store.hasFullLocalSession) }

    private func loadPresets() async {
        guard !project.isEmpty else { return }
        await workflows.load(store.taskSource, project: project)
    }

    private func submit() {
        guard ready else { return }
        let trimmed = details.trimmingCharacters(in: .whitespacesAndNewlines)
        store.submitTaskDraft($draft, project: project.isEmpty ? nil : project, planFirst: planFirst && preset == nil,
                              details: trimmed, preset: preset)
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
            let data = try JSONSerialization.data(withJSONObject: ["all": change.all, "starts": change.starts])
            let json = String(decoding: data, as: UTF8.self)
            do {
                _ = try await client.updateModels(digest: change.digest, fields: ["scope": change.project, "new-task": json], password: password)
            } catch ToolrollClientError.passwordRequired { throw TaskSettingsError.password }
        })
    }
}
