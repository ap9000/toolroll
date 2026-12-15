import SwiftUI
import ToolrollCompanionCore
import ToolrollShared

/// A workflow card's decision on iPhone: approve or send back, pick an option, or reply — each signed with Face ID for
/// exactly this card. A subagent's question and allowing browser use stay on the Mac (Codex review, parity plan).
struct FlowDecisionView: View {
    @Bindable var appState: CompanionAppState
    let read: FlowCardRead
    @Environment(\.dismiss) private var dismiss
    @State private var note = ""
    @State private var problem: String?
    @State private var doneText: String?
    @FocusState private var noteFocused: Bool

    private var card: FlowCardRead.Card { read.card }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    header
                    if let draft = card.draft, read.kind == .decide {
                        section(draft.title.isEmpty ? "Draft" : draft.title, text: draft.text)
                    } else if let output = card.outputs.last, !output.text.isEmpty {
                        section(output.title.isEmpty ? "Latest step" : output.title, text: output.text)
                    }
                    if let choose = card.choose, !choose.summary.isEmpty, read.kind == .choose || read.kind == .reply {
                        Text(choose.summary)
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 24)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(ToolrollTheme.paper)
            .composerBar { dock }
            .navigationTitle(read.flow.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
            .overlay(alignment: .bottom) {
                if let doneText {
                    DoneToast(text: doneText)
                        .padding(.bottom, 150)
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                }
            }
            .animation(.snappy, value: doneText)
        }
        .themedSheetBackground()
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(card.title)
                .font(.title3.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            Text(read.flow.project)
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
            if let waiting = card.waiting, !waiting.isEmpty {
                Text(waiting)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 2)
            }
        }
    }

    private func section(_ title: String, text: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(ToolrollTheme.muted)
            Text(text)
                .font(.body)
                .foregroundStyle(ToolrollTheme.ink)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
    }

    @ViewBuilder private var dock: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let problem {
                Text(problem)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
            switch read.kind {
            case .decide:
                noteField("Note for the workflow (optional)")
                HStack(spacing: 10) {
                    Button("Send back") { send(.sendBack) }
                        .buttonStyle(.bordered)
                        .buttonBorderShape(.capsule)
                        .controlSize(.large)
                        .accessibilityIdentifier("flow.sendBack")
                    Button {
                        send(.approve)
                    } label: {
                        Label("Approve", systemImage: "faceid")
                            .fontWeight(.semibold)
                            .frame(maxWidth: .infinity)
                            .themedProminentForeground()
                    }
                    .buttonStyle(.borderedProminent)
                    .buttonBorderShape(.capsule)
                    .controlSize(.large)
                    .accessibilityIdentifier("flow.approve")
                }
            case .choose:
                ForEach(card.choose?.options ?? []) { option in
                    Button {
                        send(.option(option))
                    } label: {
                        Text(option.label)
                            .fontWeight(.medium)
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .controlSize(.large)
                }
                if card.choose?.reply ?? true {
                    replyRow(placeholder: "Or reply in your own words")
                }
            case .reply:
                replyRow(placeholder: "Your reply")
            case .elsewhere, .none:
                Label(read.said ?? (read.kind == .none ? "Nothing on this card waits on you now." : "Answer this on your Mac."),
                      systemImage: read.kind == .none ? "checkmark.circle" : "desktopcomputer")
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .disabled(appState.actionInFlight || doneText != nil)
        .padding(.horizontal, 20)
        .padding(.top, 12)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollTheme.isSystemTheme ? AnyShapeStyle(.bar) : AnyShapeStyle(ToolrollTheme.paper))
    }

    private func noteField(_ placeholder: String) -> some View {
        TextField(placeholder, text: $note, axis: .vertical)
            .lineLimit(1...4)
            .font(.subheadline)
            .focused($noteFocused)
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .frame(minHeight: 44)
            .composerFill()
            .accessibilityLabel(placeholder)
    }

    private func replyRow(placeholder: String) -> some View {
        HStack(alignment: .bottom, spacing: 8) {
            noteField(placeholder)
            let empty = note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            Button {
                send(.reply(note))
            } label: {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.system(size: 32))
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(.white, empty ? ToolrollTheme.disabledFill : ToolrollTheme.ink)
            }
            .disabled(empty)
            .accessibilityLabel("Send reply")
        }
    }

    private func send(_ choice: FlowDecisionChoice) {
        problem = nil
        noteFocused = false
        Task {
            let noteForAct: String? = { if case .reply = choice { return nil } else { return note } }()
            switch await appState.decideFlow(read, choice: choice, note: noteForAct) {
            case .done(let said):
                doneText = said
                try? await Task.sleep(for: .milliseconds(900))
                appState.flowDecision = nil
                dismiss()
            case .changed:
                problem = FlowDecisionCopy.changed
            case .failed(let message):
                problem = message
            }
        }
    }
}
