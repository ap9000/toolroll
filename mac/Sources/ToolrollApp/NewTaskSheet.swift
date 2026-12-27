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
    @State private var selectedPresetId: String? = nil
    @State private var presets: [WorkflowPresetSummary] = WorkflowPresetSummary.builtInPresets
    @State private var customizingEdit: WorkflowEdit?
    @FocusState private var titleFocused: Bool

    public init(store: WorkbenchStore) {
        self.store = store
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

            WorkflowPresetPicker(
                presets: presets,
                selectedPresetId: $selectedPresetId,
                onCustomize: { preset in
                    Task {
                        let resolved = store.resolvedProjectPath(for: project.isEmpty ? nil : project)
                        if let resolved, let client = store.client,
                           let live = try? await client.workflowOpen(project: resolved, id: preset.templateId) {
                            customizingEdit = live
                        } else {
                            customizingEdit = WorkflowEdit.presetExample(for: preset.id)
                        }
                    }
                }
            )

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

                Button(draft.isSending ? "Filing…" : draft.problem == nil ? "File task" : "Retry") {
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
        .task(id: project) {
            if let client = store.client,
               let response = try? await client.workflowPresets(project: store.resolvedProjectPath(for: project.isEmpty ? nil : project)),
               !response.presets.isEmpty {
                presets = response.presets
            }
        }
        .sheet(item: Binding(
            get: { customizingEdit.map { CustomizingEditItem(id: $0.id, edit: $0) } },
            set: { if $0 == nil { customizingEdit = nil } }
        )) { item in
            WorkflowPresetEditorView(source: item.edit, close: { customizingEdit = nil })
        }
    }

    private struct CustomizingEditItem: Identifiable {
        let id: String
        let edit: WorkflowEdit
    }

    private func submit() {
        let trimmed = details.trimmingCharacters(in: .whitespacesAndNewlines)
        let presetNote: String = {
            guard let selectedPresetId, let preset = presets.first(where: { $0.id == selectedPresetId }) else { return "" }
            return "Workflow preset: \(preset.name) (\(preset.steps.map(\.title).joined(separator: " → ")))"
        }()
        let combined = [trimmed, presetNote].filter { !$0.isEmpty }.joined(separator: "\n\n")
        store.submitTaskDraft($draft, project: project.isEmpty ? nil : project, planFirst: planFirst,
                              details: combined)
    }
}
