import SwiftUI
import ToolrollCompanionCore
import ToolrollShared
import ToolrollSharedUI

/// A workflow card's decision on iPhone: approve or send back, pick an option, or reply — each signed with Face ID for
/// exactly this card. Tool and browser permissions need separate approval.
struct FlowDecisionView: View {
    @Bindable var appState: CompanionAppState
    let read: FlowCardRead
    @Environment(\.dismiss) private var dismiss
    @State private var note = ""
    @State private var sending: FlowDecisionChoice?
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
            .phoneTitle(read.flow.name)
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
                }
            }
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
            if replyTooLong {
                Text("Shorten your reply to 2,000 characters.").font(.footnote).foregroundStyle(ToolrollTheme.dangerInk)
            } else if let problem {
                Text(problem)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }
            switch read.kind {
            case .decide:
                noteField("Note for the workflow (optional)")
                let feedback = FeedbackNote(note)
                FeedbackCount(feedback)
                CardActionRow {
                    Button { send(.approve) } label: { Label("Approve", systemImage: "faceid") }
                        .buttonStyle(ThemeButtonStyle(busy: sending == .approve))
                        .accessibilityIdentifier("flow.approve")
                    Button { send(.sendBack) } label: { Label("Send back", systemImage: "faceid") }
                        .buttonStyle(ThemeButtonStyle(.secondary, busy: sending == .sendBack))
                        .accessibilityIdentifier("flow.sendBack")
                }
                .disabled(feedback.tooLong)
            case .choose:
                ForEach(card.choose?.options ?? []) { option in
                    Button { send(.option(option)) } label: { Label(option.label, systemImage: "faceid") }
                        .buttonStyle(ThemeButtonStyle(.secondary, busy: sending == .option(option)))
                }
                if card.choose?.reply ?? true {
                    replyRow(placeholder: "Or reply in your own words")
                }
            case .reply:
                replyRow(placeholder: "Your reply")
            case .elsewhere, .none:
                Label(read.said ?? (read.kind == .none ? "Nothing on this card waits on you now." : "This step isn’t supported in this version of Toolroll."),
                      systemImage: read.kind == .none ? "checkmark.circle" : "info.circle")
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

    private var replyTooLong: Bool {
        (read.kind == .reply || read.kind == .choose) && FeedbackNote(note).count > 2000
    }

    private func replyRow(placeholder: String) -> some View {
        let feedback = FeedbackNote(note)
        return VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            HStack(alignment: .bottom, spacing: DesignTokens.spaceSm) {
                noteField(placeholder)
                Button {
                    send(.reply(feedback.text))
                } label: {
                    Label("Send", systemImage: "faceid")
                }
                .buttonStyle(ThemeButtonStyle(expand: false, busy: sending == .reply(feedback.text)))
                .disabled(!feedback.canSend || replyTooLong)
                .accessibilityLabel("Send reply")
            }
        }
    }

    private func send(_ choice: FlowDecisionChoice) {
        let scope = appState.chatScope
        problem = nil
        noteFocused = false
        sending = choice
        Task {
            defer { sending = nil }
            guard appState.chatScope == scope, appState.flowDecision == read else { return }
            let noteForAct: String? = { if case .reply = choice { return nil } else { return note } }()
            switch await appState.decideFlow(read, choice: choice, note: noteForAct) {
            case .done(let said):
                doneText = said
                try? await Task.sleep(for: .milliseconds(900))
                guard !Task.isCancelled, appState.chatScope == scope, appState.flowDecision == read else { return }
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
