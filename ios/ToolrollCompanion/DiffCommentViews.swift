import SwiftUI
import ToolrollCompanionCore
import struct ToolrollShared.FeedbackNote
import ToolrollSharedUI

struct LineCommentComposer: View {
    let key: DiffLineKey
    let quote: String
    let initial: String
    let atLimit: Bool
    let cancel: () -> Void
    let onSave: (String) -> Bool
    private let persist: (String) -> Void
    @State private var note: String

    init(app: CompanionAppState, review: DiffReview, key: DiffLineKey, quote: String, initial: String, atLimit: Bool, cancel: @escaping () -> Void, onSave: @escaping (String) -> Bool) {
        self.key = key
        self.quote = quote
        self.initial = initial
        self.atLimit = atLimit
        self.cancel = cancel
        self.onSave = onSave
        guard !review.task.isEmpty, let scope = app.chatScope else {
            _note = State(initialValue: initial)
            persist = { _ in }
            return
        }
        let task = review.task
        let id = AnswerDraftID(task: "line-edit\u{0}" + task, run: review.run, kind: .message,
                               id: key.line, digest: key.side + ":" + Data(key.path.utf8).base64EncodedString())
        app.loadAnswers()
        let saved = app.answerDrafts[id]
        _note = State(initialValue: saved ?? initial)
        persist = { app.saveAnswer($0, for: id, scope: scope, page: task) }
    }

    var body: some View {
        let feedback = FeedbackNote(note)
        let trimmed = feedback.text
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(key.side == "old" ? "Removed line \(key.line)" : "Line \(key.line)")
                    .foregroundStyle(.secondary)
                Text(verbatim: quote).lineLimit(1)
            }
            .font(.footnote.monospaced())
            .padding(.horizontal, 12)
            if atLimit {
                Text("Limit of \(WorkLimits.comments) comments. Remove one or send them back first.")
                    .font(.footnote).foregroundStyle(ToolrollTheme.danger).padding(.horizontal, 12)
            }
            FeedbackCount(feedback).padding(.horizontal, DesignTokens.spaceMd)
            InlineComposer(text: Binding(get: { note }, set: { note = $0; persist($0) }), prompt: "What should change here?",
                           action: initial.isEmpty || !trimmed.isEmpty ? "Save" : "Delete", label: "Comment",
                           enabled: !atLimit && !feedback.tooLong && (!initial.isEmpty || !trimmed.isEmpty), cancel: cancel) {
                if onSave(trimmed) { persist("") }
            }
        }
        .composerDock()
    }
}

/// Every comment before they go back, and an optional note for the whole result. One send makes one revision, which
/// plans afresh and waits for its plan's approval.
struct SendBackComposer: View {
    let app: CompanionAppState
    @Bindable var review: DiffReview
    let current: Bool
    let cancel: () -> Void
    let onSend: () async -> Void
    @State private var editing: DiffReview.Draft?

    private var grouped: [(path: String, drafts: [DiffReview.Draft])] {
        Dictionary(grouping: review.drafts, by: \.key.path)
            .map { ($0.key, $0.value.sorted { ($0.key.line, $0.key.side) < ($1.key.line, $1.key.side) }) }
            .sorted { $0.path < $1.path }
    }

    var body: some View {
        if let draft = editing {
            LineCommentComposer(app: app, review: review, key: draft.key, quote: draft.quote, initial: draft.note, atLimit: !review.canAddComment(for: draft.key), cancel: { editing = nil }) { note in
                guard review.setComment(note, for: draft.key, quote: draft.quote) else { return false }
                editing = nil
                return true
            }
        } else {
            summary
        }
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !grouped.isEmpty {
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(grouped, id: \.path) { group in
                            VStack(alignment: .leading, spacing: 8) {
                                Text(group.path)
                                    .font(.caption.monospaced())
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .fixedSize(horizontal: false, vertical: true)
                                VStack(spacing: 0) {
                                    ForEach(Array(group.drafts.enumerated()), id: \.element.id) { index, draft in
                                        HStack(alignment: .top, spacing: 10) {
                                            VStack(alignment: .leading, spacing: 3) {
                                                Text(draft.key.side == "old" ? "Removed line \(draft.key.line)" : "Line \(draft.key.line)")
                                                    .font(.caption.monospacedDigit())
                                                    .foregroundStyle(ToolrollTheme.muted)
                                                Text(draft.note)
                                                    .textSelection(.enabled)
                                                    .font(.subheadline)
                                                    .foregroundStyle(ToolrollTheme.ink)
                                                    .fixedSize(horizontal: false, vertical: true)
                                                let feedback = FeedbackNote(draft.note)
                                                if feedback.tooLong { FeedbackCount(feedback) }
                                            }
                                            Spacer(minLength: 8)
                                            Button { editing = draft } label: {
                                                Image(systemName: "pencil").frame(width: 44, height: 44)
                                            }
                                            .accessibilityLabel("Edit comment")
                                            Button {
                                                review.removeComment(draft.key)
                                            } label: {
                                                Image(systemName: "xmark").font(.caption.weight(.semibold)).frame(width: 44, height: 44)
                                            }
                                            .foregroundStyle(ToolrollTheme.muted)
                                            .accessibilityLabel("Remove this comment")
                                        }
                                        .padding(.leading, 14)
                                        .padding(.vertical, 4)
                                        if index < group.drafts.count - 1 { Divider().overlay(ToolrollTheme.hairline).padding(.leading, 14) }
                                    }
                                }
                                .card()
                            }
                        }
                    }
                }
                .frame(maxHeight: 140)
                .scrollBounceBehavior(.basedOnSize)
                .disabled(review.sending)
            }
            if !current {
                Text("This result changed. Review the latest result before sending feedback.")
                    .font(.footnote).foregroundStyle(ToolrollTheme.danger)
            } else if let problem = review.sendProblem {
                Text(problem).font(.footnote).foregroundStyle(ToolrollTheme.danger)
            } else if review.hasLongComment {
                Text("Edit the long comment to shorten it.")
                    .font(DesignTokens.typeFootnote)
            } else if !review.feedback.tooLong {
                Text("This asks an agent for changes. It doesn’t approve the result.")
                    .font(DesignTokens.typeFootnote).foregroundStyle(.secondary).padding(.horizontal, DesignTokens.spaceMd)
            }
            FeedbackCount(review.feedback).padding(.horizontal, DesignTokens.spaceMd)
            InlineComposer(text: Binding(get: { review.overallNote }, set: { review.type($0) }), prompt: grouped.isEmpty ? "What should change?" : "Add note",
                           action: "Send back", fieldIdentifier: grouped.isEmpty ? nil : "Optional note",
                           busy: review.sending, enabled: current && review.canSend, autofocus: grouped.isEmpty, cancel: cancel) {
                Task { await onSend() }
            }
        }
        .composerDock()
    }
}

/// Every changed file, to jump straight to one.
struct DiffFilesView: View {
    let files: [ResultDiffEntry]
    let current: Int
    let comments: [String: Int]
    let onPick: (ResultDiffEntry) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List(files) { entry in
            Button {
                onPick(entry)
                dismiss()
            } label: {
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text((entry.path as NSString).lastPathComponent)
                            .font(.subheadline.weight(entry.file == current ? .semibold : .medium))
                            .foregroundStyle(ToolrollTheme.ink)
                        let folder = (entry.path as NSString).deletingLastPathComponent
                        if !folder.isEmpty {
                            Text(folder)
                                .font(.caption.monospaced())
                                .foregroundStyle(ToolrollTheme.muted)
                                .lineLimit(1)
                                .truncationMode(.head)
                        }
                    }
                    Spacer(minLength: 8)
                    if let count = comments[entry.path], count > 0 {
                        Label("\(count)", systemImage: "text.bubble")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(ToolrollTheme.ink)
                            .accessibilityLabel(count == 1 ? "1 comment" : "\(count) comments")
                    }
                    HStack(spacing: 5) {
                        Text("+\(entry.additions)").foregroundStyle(ToolrollTheme.success)
                        Text("−\(entry.deletions)").foregroundStyle(ToolrollTheme.danger)
                    }
                    .font(.footnote.monospaced().weight(.medium))
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .listRowBackground(entry.file == current ? ToolrollTheme.raised : ToolrollTheme.surface)
            .accessibilityAddTraits(entry.file == current ? .isSelected : [])
        }
        .scrollContentBackground(.hidden)
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .themedSheetBackground()
        .navigationTitle("\(files.count) files")
        .navigationBarTitleDisplayMode(.inline)
    }
}
