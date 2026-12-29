import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

struct FlowDecisionSheet: View {
    @Bindable var store: WorkbenchStore
    let session: FlowDecisionSession
    @Environment(\.dismiss) private var dismiss
    @State private var note = ""
    @State private var draft = ""
    @State private var sending = false
    @State private var liveSkillSession: SkillStepSession?
    @State private var skillProblem: String?

    private var card: FlowDecisionCard { session.card }

    var body: some View {
        Group {
            if let liveSkillSession {
                SkillThreadWorkspaceView(
                    threadTitle: card.title,
                    workflowSubtitle: "\(session.flow.name) · \(session.flow.project)",
                    upstreamLabel: card.outputs?.last?.title,
                    upstreamSummary: card.outputs?.last?.text,
                    session: liveSkillSession,
                    onPerformAction: { action in
                        guard let client = store.client else {
                            throw ToolrollClientError.refused("Not connected to Toolroll.")
                        }
                        let response = try await client.workflowSkillAct(flow: session.flow.id, card: card.id, action: action)
                        Task { await store.refreshAll() }
                        return response
                    },
                    onRead: {
                        guard let client = store.client else {
                            throw ToolrollClientError.refused("Not connected to Toolroll.")
                        }
                        return try await client.workflowSkillRead(flow: session.flow.id, card: card.id).session
                    },
                    onClose: { dismiss() }
                )
                .frame(minWidth: 820, idealWidth: 960, minHeight: 560, idealHeight: 680)
            } else {
                decisionBody
            }
        }
        .task(id: session.id) { await readSkill() }
    }

    private func readSkill() async {
        guard card.ask == .none, let client = store.client, !store.activeProfile.isDemo else { return }
        skillProblem = nil
        do {
            liveSkillSession = try await client.workflowSkillRead(flow: session.flow.id, card: card.id).session
        } catch ToolrollClientError.httpStatus(404, _) {
            liveSkillSession = nil
        } catch is CancellationError {
            return
        } catch {
            skillProblem = "Couldn’t read this step. Check the connection and try again."
        }
    }

    private var decisionBody: some View {
        VStack(alignment: .leading, spacing: 16) {
            header
            if let draftCard = card.draft, case .decide = card.ask {
                VStack(alignment: .leading, spacing: 6) {
                    Text(draftCard.title.isEmpty ? "Draft" : draftCard.title)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                    TextEditor(text: $draft)
                        .font(.system(size: 13))
                        .scrollContentBackground(.hidden)
                        .padding(8)
                        .frame(minHeight: 120, maxHeight: 220)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .accessibilityLabel("Draft")
                }
            } else if let output = card.outputs?.last, !output.text.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(output.title.isEmpty ? "Latest step" : output.title)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                    ScrollView {
                        Text(output.text)
                            .font(.system(size: 13))
                            .foregroundStyle(ToolrollPalette.ink)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 180)
                    .padding(10)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
            }
            controls
        }
        .padding(22)
        .frame(width: 520)
        .background(ToolrollPalette.ground)
        .onAppear { draft = card.draft?.text ?? "" }
        .disabled(sending)
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(card.title)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            Text("\(session.flow.name) · \(session.flow.project)")
                .font(.system(size: 12))
                .foregroundStyle(ToolrollPalette.muted)
            if let waiting = card.waiting, !waiting.isEmpty {
                Text(waiting)
                    .font(.system(size: 13))
                    .foregroundStyle(ToolrollPalette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 4)
            }
        }
    }

    @ViewBuilder private var controls: some View {
        switch card.ask {
        case .decide:
            noteField(placeholder: "Note for the workflow (optional)")
            let feedback = FeedbackNote(note)
            FeedbackCount(feedback)
            HStack {
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Spacer()
                Button("Send back") { send { await store.decideFlow(session, decision: .sendBack, note: note, draft: nil, from: $0) } }
                    .buttonStyle(KitButtonStyle(.ghost))
                    .disabled(feedback.tooLong)
                Button("Approve") {
                    let edited = card.draft != nil && draft != card.draft?.text ? draft : nil
                    send { await store.decideFlow(session, decision: .approve, note: note, draft: edited, from: $0) }
                }
                .buttonStyle(KitButtonStyle(.primary))
                .accessibilityIdentifier("flow.approve")
                .keyboardShortcut(.defaultAction)
                .disabled(feedback.tooLong)
            }
        case .choose(let choose):
            VStack(alignment: .leading, spacing: 8) {
                if !choose.summary.isEmpty {
                    Text(choose.summary)
                        .font(.system(size: 13))
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                ForEach(choose.options) { option in
                    Button {
                        send { await store.chooseFlow(session, entry: choose.entry, option: option, reply: nil, from: $0) }
                    } label: {
                        Text(option.label)
                            .font(.system(size: 13, weight: .medium))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 9)
                            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                }
            }
            if choose.reply {
                replyRow(choose)
            }
        case .reply(let choose):
            replyRow(choose)
        case .elsewhere(let reason):
            Text(reason)
                .font(.system(size: 13))
                .foregroundStyle(ToolrollPalette.muted)
                .fixedSize(horizontal: false, vertical: true)
            openRow
        case .none:
            Text(skillProblem ?? "Nothing on this card waits on you now.")
                .font(.system(size: 13))
                .foregroundStyle(skillProblem == nil ? ToolrollPalette.muted : ToolrollPalette.danger)
            if skillProblem != nil {
                Button("Try again") { Task { await readSkill() } }
                    .buttonStyle(KitButtonStyle(.ghost))
            }
            openRow
        }
    }

    private func noteField(placeholder: String) -> some View {
        TextField(placeholder, text: $note, axis: .vertical)
            .textFieldStyle(.plain)
            .font(.system(size: 13))
            .lineLimit(1...4)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func replyRow(_ choose: FlowDecisionCard.Choose) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            noteField(placeholder: choose.options.isEmpty ? "Your reply" : "Or reply in your own words")
            let feedback = FeedbackNote(note)
            FeedbackCount(feedback)
            HStack {
                Button("Cancel") { dismiss() }
                    .keyboardShortcut(.cancelAction)
                Spacer()
                Button("Send") { send { await store.chooseFlow(session, entry: choose.entry, option: nil, reply: feedback.text, from: $0) } }
                    .buttonStyle(KitButtonStyle(.primary))
                    .keyboardShortcut(.defaultAction)
                    .disabled(!feedback.canSend)
            }
        }
    }

    private var openRow: some View {
        HStack {
            Button("Cancel") { dismiss() }
                .keyboardShortcut(.cancelAction)
            Spacer()
            Button("Open workflow") {
                store.openInBrowser(path: "\(session.flow.href)?card=\(card.id)")
                dismiss()
            }
            .buttonStyle(KitButtonStyle(.primary))
            .keyboardShortcut(.defaultAction)
        }
    }

    private func send(_ act: @escaping (Sender) async -> Bool) {
        sending = true
        Task { [sender = store.sender] in
            let done = await act(sender)
            sending = false
            if done { dismiss() }
        }
    }
}
