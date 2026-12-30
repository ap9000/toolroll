import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

struct FlowDecisionSheet: View {
    @Bindable var store: WorkbenchStore
    let session: FlowDecisionSession
    @Environment(\.dismiss) private var dismiss
    @State private var note = ""
    @State private var reads = WorkflowStepReads()
    @State private var snapshots: [String: MergeConfirmation] = [:]
    @State private var draft = ""
    @State private var sending = false
    @State private var submitProblem: String?
    @State private var liveSkillSession: SkillStepSession?
    @State private var skillProblem: String?

    private var card: FlowDecisionCard { session.card }

    var body: some View {
        let skillSize = card.progress == nil && card.ask == .none && store.client != nil && !store.activeProfile.isDemo
        Group {
            if let liveSkillSession {
                SkillThreadWorkspaceView(
                    threadTitle: card.title,
                    workflowSubtitle: "\(session.flow.name) · \(session.flow.project)",
                    upstreamLabel: card.outputs?.last?.title,
                    upstreamSummary: card.outputs?.last?.text,
                    session: liveSkillSession,
                    onPerformAction: { action in
                        guard store.flowDecision == session, let client = store.client else {
                            throw ToolrollClientError.refused("Not connected to Toolroll.")
                        }
                        let response = try await client.workflowSkillAct(flow: session.flow.id, card: card.id, action: action)
                        guard isCurrent(client) else {
                            throw ToolrollClientError.refused(WorkbenchStore.reconnectedWords)
                        }
                        store.act { await store.refreshAll() }
                        return response
                    },
                    onRead: {
                        guard store.flowDecision == session, let client = store.client else {
                            throw ToolrollClientError.refused("Not connected to Toolroll.")
                        }
                        let fresh = try await client.workflowSkillRead(flow: session.flow.id, card: card.id).session
                        guard isCurrent(client) else {
                            throw ToolrollClientError.refused(WorkbenchStore.reconnectedWords)
                        }
                        return fresh
                    },
                    onClose: { dismiss() }
                )
            } else if let progress = card.progress {
                ScrollView {
                    VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
                        HStack {
                            Button("Close") { store.flowDecision = nil }
                            Spacer()
                            Button("Refresh") {
                                Task {
                                    await store.openFlowDecision(href: "/flows/\(session.flow.id)?card=\(card.id)")
                                    reads = WorkflowStepReads()
                                }
                            }
                        }
                        header
                        WorkflowSteps(progress, reads: reads, read: load, act: act)
                        decisionBody
                    }.padding(DesignTokens.spaceMd)
                }
                .safeAreaInset(edge: .bottom) {
                    let merges = reads.merges(progress)
                    VStack(alignment: .leading) {
                        if store.isLocalSession, let client = store.client {
                            ForEach(merges) { job in
                                if let snapshot = snapshots[job.id], snapshot.finish == job.finish {
                                    let inline = merges.count == 1 && card.ask == .none
                                    if !inline { Text(verbatim: job.title).font(DesignTokens.typeHeadline) }
                                    HomeMerge(store: store, client: client, title: job.title, snapshot: snapshot, embedded: inline,
                                              merged: { reads.reload(job.id) })
                                        .id(job.id)
                                }
                            }
                        }
                        if card.ask != .none { controls }
                    }.disabled(sending).padding(DesignTokens.spaceMd).frame(maxWidth: .infinity).background(DesignTokens.surfaceWindow)
                }
            } else if skillSize {
                ScrollView { decisionBody }
            } else {
                decisionBody
            }
        }
        .background(DesignTokens.surfaceWindow)
        .frame(minWidth: skillSize ? 820 : nil, idealWidth: skillSize ? 960 : nil,
               minHeight: skillSize ? 560 : nil, idealHeight: skillSize ? 680 : nil)
        .task(id: session.id) { await readSkill() }
    }

    private func load(_ id: String) async throws -> WorkflowSteps.Job {
        guard let client = store.client, isCurrent(client) else { throw CancellationError() }
        let steps = try await client.fetchSteps(taskId: id)
        guard isCurrent(client), steps.task.id == id else { throw CancellationError() }
        let snapshot = MergeConfirmation(steps: steps, session: store.terminalStore.sessionGeneration)
        snapshots[id] = snapshot
        return .init(id: id, title: steps.task.title, state: steps.headline ?? steps.task.state ?? "Unknown",
                     output: steps.cards.filter { $0.state == "done" || $0.state == "stuck" || $0.state == "current" }.map(\.sentence), done: steps.task.state == "done",
                     run: steps.liveRun, retry: steps.retry, finish: snapshot?.finish ?? (steps.finish?.step == "merge" || steps.movedToRoadmap != nil ? nil : steps.finish))
    }

    private func act(_ job: WorkflowSteps.Job) async throws -> String {
        guard let client = store.client, isCurrent(client), store.isLocalSession else { throw CancellationError() }
        if let run = job.run { return try await client.stopTask(taskId: job.id, runId: run) }
        guard let retry = job.retry else { throw CancellationError() }
        return try await client.retryTask(taskId: job.id, runId: retry.run, digest: retry.digest)
    }

    private func isCurrent(_ client: ToolrollClient) -> Bool {
        !Task.isCancelled && store.client === client && store.flowDecision == session
    }

    private func readSkill() async {
        guard card.ask == .none, let client = store.client, !store.activeProfile.isDemo, isCurrent(client) else { return }
        skillProblem = nil
        do {
            let fresh = try await client.workflowSkillRead(flow: session.flow.id, card: card.id).session
            guard isCurrent(client) else { return }
            liveSkillSession = fresh
        } catch ToolrollClientError.httpStatus(404, _) {
            guard isCurrent(client) else { return }
            liveSkillSession = nil
        } catch is CancellationError {
            return
        } catch {
            guard isCurrent(client) else { return }
            skillProblem = "Couldn’t read this step. Check the connection and try again."
        }
    }

    private var decisionBody: some View {
        VStack(alignment: .leading, spacing: 16) {
            if card.progress == nil { header }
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
            if let submitProblem, !submitProblem.isEmpty {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.danger)
                        .accessibilityHidden(true)
                    Text(submitProblem)
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.danger)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                }
                .padding(10)
                .background(ToolrollPalette.danger.opacity(0.09), in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            }
            if card.progress == nil { controls }
        }
        .padding(card.progress == nil ? DesignTokens.spaceXl : 0)
        .frame(width: card.progress == nil ? 520 : nil)
        .background(card.progress == nil ? ToolrollPalette.ground : .clear)
        .disabled(sending)
        .interactiveDismissDisabled(sending)
        .onChange(of: session.id, initial: true) { _, _ in
            draft = card.draft?.text ?? ""
            submitProblem = nil
        }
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
                if card.progress == nil {
                    Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                }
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
            } else {
                HStack {
                    Button("Cancel") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                    Spacer()
                }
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
        guard !sending else { return }
        sending = true
        submitProblem = nil
        Task { [sender = store.sender] in
            guard store.still(sender) != nil, store.flowDecision == session else { sending = false; return }
            let done = await act(sender)
            sending = false
            guard !done, store.still(sender) != nil, store.flowDecision == session else { return }
            submitProblem = store.notice?.kind == .refusal
                ? store.notice?.message
                : "Couldn't send that choice. Try again."
        }
    }
}
