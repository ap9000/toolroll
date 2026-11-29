import SwiftUI
import ToolrollCompanionCore

/// A comment on one line: the line, quoted, and what should change about it. Saved as a draft on this phone only.
struct LineCommentSheet: View {
    let target: DiffFileView.CommentTarget
    let initial: String
    let onSave: (String) -> Void
    @State private var note: String
    @FocusState private var focused: Bool
    @Environment(\.dismiss) private var dismiss

    init(target: DiffFileView.CommentTarget, initial: String, onSave: @escaping (String) -> Void) {
        self.target = target
        self.initial = initial
        self.onSave = onSave
        _note = State(initialValue: initial)
    }

    private var trimmed: String { note.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var over: Bool { trimmed.count > WorkLimits.noteChars }

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 6) {
                    Text("\((target.key.path as NSString).lastPathComponent) · \(target.key.side == "old" ? "removed line" : "line") \(target.key.line)")
                        .font(.caption.monospaced())
                        .foregroundStyle(ToolrollTheme.muted)
                    Text(target.quote.isEmpty ? " " : target.quote)
                        .font(.footnote.monospaced())
                        .foregroundStyle(ToolrollTheme.ink)
                        .lineLimit(3)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(target.kind == .addition ? ToolrollTheme.diffAddFill : target.kind == .deletion ? ToolrollTheme.diffDelFill : ToolrollTheme.raised,
                                    in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                TextField("What should change here?", text: $note, axis: .vertical)
                    .lineLimit(3...8)
                    .focused($focused)
                    .padding(12)
                    .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .accessibilityLabel("Comment")
                if over {
                    Text("Keep it under \(WorkLimits.noteChars.formatted()) characters.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.danger)
                }
                Spacer(minLength: 0)
            }
            .padding(20)
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .navigationTitle(initial.isEmpty ? "Comment" : "Edit comment")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(initial.isEmpty || !trimmed.isEmpty ? "Save" : "Delete") {
                        onSave(trimmed)
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .disabled(over || (initial.isEmpty && trimmed.isEmpty))
                }
            }
            .onAppear { focused = true }
        }
        .presentationDetents([.medium, .large])
        .tint(ToolrollTheme.ink)
    }
}

/// Every comment before they go back, and an optional note for the whole result. One send makes one revision, which
/// plans afresh and waits for its plan's approval.
struct SendBackSheet: View {
    @Bindable var review: DiffReview
    let onSend: () async -> Void
    @Environment(\.dismiss) private var dismiss

    private var grouped: [(path: String, drafts: [DiffReview.Draft])] {
        Dictionary(grouping: review.drafts, by: \.key.path)
            .map { ($0.key, $0.value.sorted { ($0.key.line, $0.key.side) < ($1.key.line, $1.key.side) }) }
            .sorted { $0.path < $1.path }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    ForEach(grouped, id: \.path) { group in
                        VStack(alignment: .leading, spacing: 8) {
                            Text(group.path)
                                .font(.caption.monospaced())
                                .foregroundStyle(ToolrollTheme.muted)
                                .lineLimit(1)
                                .truncationMode(.head)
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
                    VStack(alignment: .leading, spacing: 8) {
                        SectionLabel("Anything else")
                        TextField("Optional note for the whole change", text: $review.overallNote, axis: .vertical)
                            .lineLimit(2...6)
                            .padding(12)
                            .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                    }
                    if let problem = review.sendProblem {
                        Text(problem)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.danger)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(20)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 8) {
                    Button {
                        Task { await onSend() }
                    } label: {
                        if review.sending { ProgressView().tint(ToolrollTheme.onInk) } else { Text("Send back") }
                    }
                    .buttonStyle(SignalButtonStyle())
                    .disabled(review.sending || !review.hasSomethingToSend)
                    Text("Nothing is built until you approve the revision's plan.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                }
                .padding(.horizontal, 20)
                .padding(.top, 10)
                .padding(.bottom, 8)
                .background(ToolrollTheme.paper)
            }
            .navigationTitle("Send back")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
        }
        .tint(ToolrollTheme.ink)
    }
}

/// Every changed file, to jump straight to one.
struct DiffFilesSheet: View {
    let files: [ResultDiffEntry]
    let current: Int
    let comments: [String: Int]
    let onPick: (ResultDiffEntry) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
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
            .navigationTitle("\(files.count) files")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .tint(ToolrollTheme.ink)
    }
}
