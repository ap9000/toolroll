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
    @State private var selectedPresetId: String?
    @State private var presets: [WorkflowPresetSummary] = []
    @State private var presetsProject: String?
    @State private var customizing: WorkflowPresetSummary?
    @FocusState private var titleFocused: Bool

    public init(store: WorkbenchStore, preset: String? = nil) {
        self.store = store
        _selectedPresetId = State(initialValue: preset)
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

            if !store.allProjects.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Project")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                    Picker("", selection: $project) {
                        Text("Default project").tag("")
                        ForEach(store.allProjects, id: \.self) { proj in
                            Text(proj).tag(proj)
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

            if !project.isEmpty, !presets.isEmpty {
                WorkflowPresetPicker(presets: presets, selectedPresetId: $selectedPresetId,
                                     onCustomize: canCustomize ? { customizing = $0 } : nil)
            }

            if preset == nil {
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
                .disabled(draft.isEmpty || draft.isSending)
            }
        }
        .disabled(draft.isSending)
        .padding(20)
        .frame(width: 520)
        .background(ToolrollPalette.paper)
        .onAppear {
            project = store.selectedProject ?? ""
            titleFocused = true
        }
        .task(id: project) { await loadPresets() }
        .sheet(item: $customizing, onDismiss: { Task { await loadPresets() } }) { preset in
            MacWorkflowSheet(store: store, project: project, workflowID: preset.workflow ?? preset.templateId)
        }
    }

    private var preset: WorkflowPresetSummary? {
        project.isEmpty ? nil : presets.first { $0.id == selectedPresetId }
    }

    private var canCustomize: Bool {
        presetsProject == project && (store.activeProfile.isDemo || store.isLocalSession && store.client != nil)
    }

    private func loadPresets() async {
        guard !project.isEmpty else { return }
        let asked = project
        var read: [WorkflowPresetSummary]? = []
        if store.activeProfile.isDemo {
            read = WorkflowPresetSummary.builtInPresets
        } else if let client = store.client, let path = store.resolvedProjectPath(for: asked) {
            read = try? await client.workflowPresets(project: path).presets
        }
        guard !Task.isCancelled, asked == project else { return }
        if read == nil, presetsProject == asked { return }
        presets = read ?? []
        presetsProject = asked
    }

    private func submit() {
        let trimmed = details.trimmingCharacters(in: .whitespacesAndNewlines)
        store.submitTaskDraft($draft, project: project.isEmpty ? nil : project, planFirst: planFirst && preset == nil,
                              details: trimmed, preset: preset)
    }
}
