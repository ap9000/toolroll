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
    @State private var customizingPreset: WorkflowPresetSummary?
    @FocusState private var titleFocused: Bool

    public init(store: WorkbenchStore, initialPresetId: String? = nil) {
        self.store = store
        _selectedPresetId = State(initialValue: initialPresetId)
    }

    private var selectedPreset: WorkflowPresetSummary? {
        guard let selectedPresetId else { return nil }
        return WorkflowPresetSummary.builtInPresets.first { $0.id == selectedPresetId }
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

            WorkflowPresetPicker(
                selectedPresetId: $selectedPresetId,
                onCustomize: { preset in customizingPreset = preset }
            )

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

            if selectedPreset == nil {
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

                Button(draft.isSending ? "Filing…" : draft.problem != nil ? "Retry" : selectedPreset.map { "Start \($0.name)" } ?? "File task") {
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
        .sheet(item: $customizingPreset) { _ in
            WorkflowPresetEditorView(
                source: WorkflowEdit.newFeatureExample(),
                initialSelectedStepId: "grill-me",
                close: { customizingPreset = nil }
            )
        }
        .onAppear {
            project = store.selectedProject ?? ""
            titleFocused = true
        }
    }

    private func submit() {
        let trimmedDetails = details.trimmingCharacters(in: .whitespacesAndNewlines)
        let presetNote = selectedPreset.map { "Workflow preset: \($0.name) (\($0.steps.map(\.title).joined(separator: " → ")))" }
        let combinedDetails = [presetNote, trimmedDetails.isEmpty ? nil : trimmedDetails].compactMap { $0 }.joined(separator: "\n\n")
        store.submitTaskDraft($draft, project: project.isEmpty ? nil : project, planFirst: selectedPreset == nil ? planFirst : true,
                              details: combinedDetails)
    }
}
