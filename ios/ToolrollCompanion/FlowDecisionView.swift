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
    @State private var reads = WorkflowStepReads()
    @State private var finish: FinishSheetItem?
    @State private var sending: FlowDecisionChoice?
    @State private var problem: String?
    @State private var doneText: String?
    @FocusState private var noteFocused: Bool

    private var card: FlowCardRead.Card { read.card }

    private var merges: [WorkflowSteps.Job] { reads.merges(card.progress) }

    var body: some View {
        let merges = merges
        NavigationStack {
            Group {
                if read.kind == .none, merges.count == 1, let job = merges.first,
                   let offer = job.finish, offer.step == "merge", let run = offer.run,
                   appState.supportsChangeSessions || appState.isDemoMode {
                    FinishSheet(appState: appState, request: .ship(task: job.id, runId: run, anyway: offer.anyway != nil),
                                workflow: AnyView(timeline))
                        .id([job.id, String(run), read.digest])
                } else {
                    ScrollView { timeline }.composerBar { dock }
                }
            }
            .refreshable {
                if let error = await appState.openFlowDecision(flow: read.flow.id, card: card.id) {
                    problem = error
                } else {
                    reads = WorkflowStepReads()
                }
            }
            .onChange(of: read.digest) { reads = WorkflowStepReads() }
            .sheet(item: $finish, onDismiss: { merges.forEach { reads.reload($0.id) } }) { item in
                FinishSheet(appState: appState, request: item.request)
            }
            .background(ToolrollTheme.paper)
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
        .presentationDetents(card.progress == nil ? [.medium, .large] : [.large])
        .presentationDragIndicator(.visible)
    }

    private var timeline: some View {
        VStack(alignment: .leading, spacing: 18) {
            header
            if let progress = card.progress {
                WorkflowSteps(progress, reads: reads, read: load, act: act)
            }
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
            if appState.supportsChangeSessions || appState.isDemoMode {
                ForEach(merges) { job in
                    if let offer = job.finish, let run = offer.run, offer.step == "merge" {
                        Button((offer.anyway == nil ? "Merge " : "Merge anyway ") + (offer.pr.map { "#\($0)" } ?? job.title)) {
                            finish = FinishSheetItem(request: .ship(task: job.id, runId: run, anyway: offer.anyway != nil))
                        }.buttonStyle(ThemeButtonStyle()).accessibilityIdentifier("step.merge." + job.id)
                    }
                }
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
            case .none where card.progress != nil:
                EmptyView()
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

    private func load(_ id: String) async throws -> WorkflowSteps.Job {
        guard appState.flowDecision == read else { throw CancellationError() }
        let steps = try await appState.chatFetch(scope: appState.chatScope) { try await $0.taskSteps(task: id) }
        guard steps.task.id == id, appState.flowDecision == read else { throw CancellationError() }
        return .init(id: id, title: steps.task.title, state: steps.headline ?? steps.task.state,
                     output: steps.cards?.filter { $0.state == .done || $0.state == .stuck || $0.state == .current }.map(\.sentence) ?? [], done: steps.task.state == "done",
                     run: steps.liveRun, retry: steps.retry, finish: steps.movedToRoadmap == nil ? steps.finish : nil)
    }

    private func act(_ job: WorkflowSteps.Job) async throws -> String {
        guard appState.flowDecision == read else { throw CancellationError() }
        if let run = job.run {
            _ = try await appState.stopTask(taskId: job.id, run: run)
            return "Stop requested"
        }
        guard let retry = job.retry else { throw CancellationError() }
        let ok = await appState.requeueTask(taskId: job.id, run: retry.run, digest: retry.digest, note: nil)
        return appState.notice(for: job.id)?.text ?? (ok ? "Retry requested" : "Couldn’t retry this step.")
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
