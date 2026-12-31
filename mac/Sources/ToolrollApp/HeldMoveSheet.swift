import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct HeldMoveBar: View {
    let from: String
    let review: () -> Void

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: "doc.text.magnifyingglass")
                .font(.title2).foregroundStyle(DesignTokens.tintAction).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text("Review files from \(from)").font(.headline).lineLimit(2)
                Text("The agent starts after you check them.").font(.subheadline).foregroundStyle(DesignTokens.textSecondaryOpaque)
            }
            Spacer(minLength: 8)
            Button("Review files", action: review)
                .buttonStyle(ThemeButtonStyle(.primary, compact: false)).fixedSize().keyboardShortcut(.defaultAction)
        }
        .padding(16)
        .background(DesignTokens.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusComposer, style: .continuous))
    }
}

struct HeldMoveSheet: View {
    let store: WorkbenchStore
    let thread: String
    let from: String
    @Environment(\.dismiss) private var dismiss
    @State private var move: ToolrollClient.HeldMove?
    @State private var busy = false
    @State private var problem: String?

    init(store: WorkbenchStore, thread: String, from: String, move: ToolrollClient.HeldMove? = nil) {
        self.store = store
        self.thread = thread
        self.from = from
        _move = State(initialValue: move)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .firstTextBaseline) {
                Text("Review files from \(from)").font(.title2.bold()).lineLimit(2)
                Spacer(minLength: 12)
                if busy { ProgressView().controlSize(.small) }
            }
            Text("These files can run programs or tell agents what to do. Start the agent only if you expected every change.")
                .foregroundStyle(DesignTokens.textSecondaryOpaque).fixedSize(horizontal: false, vertical: true)
            if let move {
                files(move)
                HeldPatchView(patch: move.patch)
            } else if problem == nil {
                ProgressView("Reading files…").frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                Spacer(minLength: 0)
            }
            if let problem {
                Label(problem, systemImage: "exclamationmark.triangle").textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Button("Not now") { dismiss() }.buttonStyle(ThemeButtonStyle(.secondary, compact: false)).keyboardShortcut(.cancelAction)
                Spacer()
                if move == nil {
                    Button("Try again") { Task { await load() } }.buttonStyle(ThemeButtonStyle(.secondary, compact: false))
                }
                Button("Start agent") { Task { await start() } }
                    .buttonStyle(ThemeButtonStyle(.primary, compact: false)).disabled(move == nil)
            }.disabled(busy)
        }
        .padding(24).frame(width: 720, height: 620)
        .interactiveDismissDisabled(busy)
        .task { if move == nil { await load() } }
    }

    private func files(_ move: ToolrollClient.HeldMove) -> some View {
        ScrollView {
            VStack(spacing: 0) {
                ForEach(move.files) { file in
                    if file.id != move.files.first?.id { Divider().padding(.leading, 42) }
                    HStack(spacing: 12) {
                        Image(systemName: Self.symbol(file.kind)).frame(width: 18).foregroundStyle(DesignTokens.tintAction).accessibilityHidden(true)
                        Text(verbatim: HeldPatchView.visible(file.path)).font(.callout.monospaced()).lineLimit(1).truncationMode(.middle).help(file.path)
                        Spacer(minLength: 12)
                        Text(Self.words(file.kind)).font(.callout).foregroundStyle(DesignTokens.textSecondaryOpaque).fixedSize()
                    }
                    .padding(.horizontal, 12).frame(height: 36).accessibilityElement(children: .combine)
                }
            }
        }
        .frame(height: min(CGFloat(move.files.count) * 37, 148))
        .background(DesignTokens.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
    }

    static func words(_ kind: String) -> String {
        switch kind {
        case "program": "Can run"
        case "instructions": "Instructions for agents"
        default: "Build or setup"
        }
    }

    static func symbol(_ kind: String) -> String {
        switch kind {
        case "program": "terminal"
        case "instructions": "text.quote"
        default: "hammer"
        }
    }

    private func load() async {
        guard let client = store.client, !busy else { return }
        busy = true
        problem = nil
        defer { busy = false }
        do { move = try await client.heldMove(thread: thread) } catch { problem = Self.words(error) }
    }

    private func start() async {
        guard let client = store.client, let move, !busy else { return }
        busy = true
        problem = nil
        do {
            try await client.startHeldMove(thread: thread, digest: move.digest)
            await store.refreshDirectChats()
            _ = await store.refreshDirectChatDetail(threadId: thread)
            dismiss()
        } catch {
            self.move = nil
            busy = false
            await load()
            problem = Self.words(error)
        }
        busy = false
    }

    private static func words(_ error: Error) -> String {
        if case ToolrollClientError.refused(let message) = error { return message }
        return "Couldn’t reach Toolroll. Try again."
    }
}

struct HeldPatchView: View {
    struct Line: Identifiable { let id: Int; let text: String }
    let lines: [Line]

    init(patch: String) {
        lines = patch.components(separatedBy: "\n").enumerated().map { Line(id: $0.offset, text: Self.visible($0.element)) }
    }

    static func visible(_ text: String) -> String {
        var shown = String.UnicodeScalarView()
        for scalar in text.unicodeScalars {
            switch scalar.properties.generalCategory {
            case .control where scalar != "\t", .format, .lineSeparator, .paragraphSeparator, .privateUse, .unassigned:
                shown.append(contentsOf: "⟨U+\(String(scalar.value, radix: 16, uppercase: true))⟩".unicodeScalars)
            default: shown.append(scalar)
            }
        }
        return String(shown)
    }

    private static func fill(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++ ") { return DesignTokens.diffAddedFill }
        if line.hasPrefix("-") && !line.hasPrefix("--- ") { return DesignTokens.diffRemovedFill }
        return .clear
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                ForEach(lines) { line in
                    Text(verbatim: line.text.isEmpty ? " " : line.text)
                        .font(line.text.hasPrefix("diff --git ") ? .callout.monospaced().bold() : .callout.monospaced())
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 12).padding(.vertical, 1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Self.fill(line.text))
                }
            }.padding(.vertical, 8).textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DesignTokens.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        .accessibilityLabel("Changed lines")
    }
}
