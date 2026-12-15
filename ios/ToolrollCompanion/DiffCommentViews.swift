import SwiftUI
import ToolrollCompanionCore

struct LineCommentComposer: View {
    let target: DiffFileView.CommentTarget
    let initial: String
    let cancel: () -> Void
    let onSave: (String) -> Void
    @State private var note: String

    init(target: DiffFileView.CommentTarget, initial: String, cancel: @escaping () -> Void, onSave: @escaping (String) -> Void) {
        self.target = target
        self.initial = initial
        self.cancel = cancel
        self.onSave = onSave
        _note = State(initialValue: initial)
    }

    var body: some View {
        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
        let over = trimmed.count > WorkLimits.noteChars
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(target.key.side == "old" ? "Removed line \(target.key.line)" : "Line \(target.key.line)")
                    .foregroundStyle(.secondary)
                Text(verbatim: target.quote).lineLimit(1)
            }
            .font(.footnote.monospaced())
            .padding(.horizontal, 12)
            if over {
                Text("Use up to \(WorkLimits.noteChars.formatted()) characters.")
                    .font(.footnote).foregroundStyle(ToolrollTheme.danger)
            }
            InlineComposer(text: $note, prompt: "What should change here?",
                           action: initial.isEmpty || !trimmed.isEmpty ? "Save" : "Delete", label: "Comment",
                           enabled: !over && (!initial.isEmpty || !trimmed.isEmpty), cancel: cancel) {
                onSave(trimmed)
            }
        }
        .composerDock()
    }
}

/// Every comment before they go back, and an optional note for the whole result. One send makes one revision, which
/// plans afresh and waits for its plan's approval.
struct SendBackComposer: View {
    @Bindable var review: DiffReview
    let current: Bool
    let cancel: () -> Void
    let onSend: () async -> Void

    private var grouped: [(path: String, drafts: [DiffReview.Draft])] {
        Dictionary(grouping: review.drafts, by: \.key.path)
            .map { ($0.key, $0.value.sorted { ($0.key.line, $0.key.side) < ($1.key.line, $1.key.side) }) }
            .sorted { $0.path < $1.path }
    }

    var body: some View {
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
                                                    .font(.subheadline)
                                                    .foregroundStyle(ToolrollTheme.ink)
                                                    .fixedSize(horizontal: false, vertical: true)
                                            }
                                            Spacer(minLength: 8)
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
            } else {
                Text("The revision waits for plan approval.")
                    .font(.footnote).foregroundStyle(.secondary).padding(.horizontal, 12)
            }
            InlineComposer(text: $review.overallNote, prompt: grouped.isEmpty ? "What should change?" : "Optional note",
                           action: "Send back", busy: review.sending, enabled: current && review.hasSomethingToSend, cancel: cancel) {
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
                            .font(.system(size: 15, weight: entry.file == current ? .semibold : .medium))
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
