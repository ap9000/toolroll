import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct ForkTaskSheet: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.dismiss) private var dismiss

    @State private var title: String = ""
    @State private var twist: String = ""
    @State private var planFirst: Bool = true
    @State private var selectedPresetName: String = ""
    @State private var isSubmitting: Bool = false
    @State private var errorText: String? = nil
    @State private var requestKey: String = DirectChatDateParser.makeHex32RequestId()
    @FocusState private var titleFocused: Bool

    @State private var parentRow: WorkRow?

    private var selectedPreset: AgentPreset? {
        store.modelsRead.presets.first(where: { $0.name == selectedPresetName })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Try another approach")
                        .font(DesignTokens.typeTitle2)
                        .foregroundStyle(ToolrollPalette.ink)
                        .accessibilityAddTraits(.isHeader)
                    if let parent = parentRow {
                        Text("\(parent.title)\(parent.project.map { " · \($0)" } ?? "")")
                            .font(DesignTokens.typeFootnote)
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }
                Spacer()
                Button("Cancel") {
                    if store.awaitingConfirmation(for: selectedPreset) { store.cancelModelChange() }
                    dismiss()
                }
                .disabled(isSubmitting)
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .keyboardShortcut(.cancelAction)
            }

            HairlineDivider()

            VStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("Title")
                        .font(DesignTokens.typeHeadline)
                        .foregroundStyle(ToolrollPalette.muted)
                    TextField("Alternative approach title…", text: $title)
                        .accessibilityLabel("Fork title")
                        .focused($titleFocused)
                        .toolrollField()
                        .font(DesignTokens.typeBody)
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text("What to try differently")
                        .font(DesignTokens.typeHeadline)
                        .foregroundStyle(ToolrollPalette.muted)
                    TextField(
                        "What should this branch try differently?",
                        text: $twist,
                        axis: .vertical
                    )
                    .accessibilityLabel("What to try differently")
                    .textFieldStyle(.plain)
                    .font(DesignTokens.typeCallout)
                    .lineLimit(3...6)
                    .padding(9)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                }

                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 5) {
                        Text("Approach")
                            .font(DesignTokens.typeHeadline)
                            .foregroundStyle(ToolrollPalette.muted)
                        Picker("Approach", selection: $planFirst) {
                            Text("Plan first").tag(true)
                            Text("Just code").tag(false)
                        }
                        .pickerStyle(.segmented)
                        .labelsHidden()
                        .accessibilityLabel("Approach")
                        .frame(width: 200)
                    }

                    if !store.modelsRead.presets.isEmpty {
                        VStack(alignment: .leading, spacing: 5) {
                            Text("Agent preset (optional)")
                                .font(DesignTokens.typeHeadline)
                                .foregroundStyle(ToolrollPalette.muted)
                            Picker("Agent preset", selection: $selectedPresetName) {
                                Text("Keep current").tag("")
                                ForEach(store.modelsRead.presets) { preset in
                                    ModelMenuLabel(provider: preset.agent, title: preset.name).tag(preset.name)
                                }
                            }
                            .labelsHidden()
                            .accessibilityLabel("Agent preset")
                        }
                    }

                    Spacer()
                }
            }
            .disabled(isSubmitting || store.modelPasswordPrompt != nil)

            if !selectedPresetName.isEmpty {
                Text("This changes the workspace’s model settings for other tasks too.")
                    .font(DesignTokens.typeCallout)
            }
            if store.awaitingConfirmation(for: selectedPreset) {
                ModelChangeFeedback(store: store) { selectedPresetName = "" }
            } else if store.modelPasswordPrompt != nil {
                Text("Finish the pending model change in Settings before starting a fork.")
                    .font(DesignTokens.typeCallout)
            } else if let errorText {
                Text(errorText)
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HairlineDivider()

            HStack {
                Text("Runs in its own branch alongside the original task.")
                    .font(DesignTokens.typeFootnote)
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
                if isSubmitting {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityLabel("Starting fork")
                }
                Button(isSubmitting ? "Starting…" : "Start fork") {
                    launchFork()
                }
                .buttonStyle(KitButtonStyle(.primary))
                .keyboardShortcut(.return, modifiers: [.command])
                .help("Start fork (⌘↵)")
                .disabled(isSubmitting || store.busyLabel != nil || store.modelPasswordPrompt != nil || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 520)
        .workspaceBackground()
        .interactiveDismissDisabled(isSubmitting)
        .onAppear {
            if parentRow == nil { parentRow = store.selectedRow }
            if let parent = parentRow, title.isEmpty {
                let cleanTitle = parent.title.hasPrefix("[Fork] ") ? parent.title : "[Fork] \(parent.title)"
                title = String(cleanTitle.prefix(116))
            }
            titleFocused = true
        }
        .onChange(of: title) { _, _ in resetRequestKey() }
        .onChange(of: twist) { _, _ in resetRequestKey() }
        .onChange(of: planFirst) { _, _ in resetRequestKey() }
        .onChange(of: selectedPresetName) { _, _ in resetRequestKey() }
    }

    private func resetRequestKey() {
        requestKey = DirectChatDateParser.makeHex32RequestId()
        errorText = nil
    }

    private func launchFork() {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !isSubmitting, !cleanTitle.isEmpty, let parent = parentRow else { return }
        guard parent.id == store.selectedRow?.id, parent.project == store.selectedRow?.project,
              selectedPresetName.isEmpty || selectedPreset != nil else {
            errorText = "The task or preset changed. Reopen the fork."
            return
        }
        let note = twist.trimmingCharacters(in: .whitespacesAndNewlines)
        isSubmitting = true
        errorText = nil
        Task { [sender = store.sender, preset = selectedPreset, plan = planFirst, key = requestKey] in
            defer { isSubmitting = false }
            guard store.still(sender) != nil, store.selectedRow?.id == parent.id else {
                errorText = "The task changed. Reopen the fork."
                return
            }
            let problem = await store.forkSelectedTask(title: cleanTitle, twist: note, planFirst: plan,
                                                       preset: preset, key: key, from: sender)
            errorText = store.awaitingConfirmation(for: preset) ? nil : problem
            if problem == nil && store.still(sender) != nil { dismiss() }
        }
    }
}
