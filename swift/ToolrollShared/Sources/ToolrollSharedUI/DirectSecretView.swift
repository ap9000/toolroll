import SwiftUI
import ToolrollShared

public struct DirectSecretView: View {
    let card: DirectChatSecretCard
    let turn: String
    let enabled: Bool
    let send: @MainActor (@MainActor () throws -> [String: String]) async throws -> Void
    @State private var entry = DirectSecretEntry()
    @State private var submission: Task<Void, Never>?
    @FocusState private var editing: Bool
    @Environment(\.undoManager) private var undoManager
    @State private var suspendedUndo: UndoManager?
    @FocusState private var receiptFocused: Bool
    @AccessibilityFocusState private var spoken: Bool
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.scenePhase) private var phase

    public init(card: DirectChatSecretCard, turn: String, enabled: Bool,
                send: @escaping @MainActor (@MainActor () throws -> [String: String]) async throws -> Void) {
        self.card = card
        self.turn = turn
        self.enabled = enabled
        self.send = send
    }

    private var outcome: String? { entry.result ?? card.result }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            if let outcome {
                (Text(verbatim: card.name).monospaced() + Text(verbatim: " · " + outcome))
                    .font(.callout).lineLimit(1).truncationMode(.middle)
                    .focusable().focused($receiptFocused).accessibilityFocused($spoken)
            } else if let choice = card.choice(entry.selected) {
                question(choice)
                    .disabled(!enabled || entry.busy)
                    .padding(DesignTokens.spaceMd)
                    .background(DesignTokens.surfaceWindow, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd))
            }
            if let problem = entry.problem, outcome == nil || problem == .recorded {
                Text(verbatim: problem.rawValue).font(.callout).foregroundStyle(.secondary)
            }
        }
        .onChange(of: editing) { _, focused in
            if focused, let undoManager, undoManager.isUndoRegistrationEnabled {
                undoManager.disableUndoRegistration()
                suspendedUndo = undoManager
            } else if !focused {
                restoreUndo()
            }
        }
        .onChange(of: outcome) { _, next in
            editing = false
            restoreUndo()
            if next != nil && next != "Saving…" {
                if voiceOver { spoken = true }
                else { receiptFocused = true }
            }
        }
        .onChange(of: card) { _, _ in entry.clear() }
        .onChange(of: enabled) { _, allowed in if !allowed { entry.clear() } }
        .onChange(of: phase) { _, next in if next == .background { leave() } }
        .onDisappear { leave() }
        #if os(macOS)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.willResignActiveNotification)) { _ in leave() }
        #else
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in leave() }
        #endif
    }

    private func restoreUndo() {
        suspendedUndo?.enableUndoRegistration()
        suspendedUndo = nil
    }

    private func leave() {
        editing = false
        restoreUndo()
        entry.clear()
        submission?.cancel()
        submission = nil
    }

    private func submit(_ choice: DirectSecretChoice) {
        guard enabled, !entry.busy, submission == nil else { return }
        submission = Task { @MainActor in
            defer { submission = nil }
            await entry.submit(choice, card: card, turn: turn, send: send)
        }
    }

    private func question(_ choice: DirectSecretChoice) -> some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            Text(verbatim: card.label).font(.headline)
            Text(verbatim: card.name).font(.callout.monospaced()).foregroundStyle(.secondary)
            if let why = card.why { Text(verbatim: why).font(.callout).foregroundStyle(.secondary) }
            if choice.replacing { Text("This replaces the saved \(card.name).").font(.callout) }
            if choice.id == "github", let repo = card.github {
                Text("Save to \(repo) without sharing the value with the agent.").font(.callout)
            }
            if choice.needsValue {
                let revision = entry.revision
                SecureField("", text: Binding(get: { entry.value }, set: { if revision == entry.revision && !entry.busy { entry.value = $0 } }))
                    .focused($editing)
                    .id(revision)
                    .accessibilityLabel(Text(verbatim: card.label))
                    .privacySensitive()
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .textContentType(nil)
                    .frame(minHeight: DesignTokens.targetTouch)
                    #else
                    .frame(minHeight: DesignTokens.targetDesktop)
                    #endif
                    .textSelection(.disabled)
                    .textFieldStyle(.plain)
                    .padding(.horizontal, DesignTokens.spaceSm)
                    .background(DesignTokens.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm))
                    #if os(iOS)
                    .opacity(phase == .active ? 1 : 0)
                    #endif
                    .onSubmit { submit(choice) }
            }
            Picker("Destination", selection: Binding(get: { choice.id }, set: { entry.select($0) })) {
                ForEach(card.choices) { item in Text(verbatim: item.title).tag(item.id) }
            }
            .labelsHidden().pickerStyle(.menu)
            #if os(iOS)
            .frame(minHeight: DesignTokens.targetTouch)
            #endif
            ViewThatFits(in: .horizontal) {
                HStack { buttons(choice) }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading) { buttons(choice) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func buttons(_ choice: DirectSecretChoice) -> some View {
        Button("Not now") { submit(.decline) }
            .buttonStyle(ThemeButtonStyle(.secondary, plain: true, expand: false))
        Button(choice.needsValue ? "Save securely" : "Continue") { submit(choice) }
            .buttonStyle(ThemeButtonStyle(expand: false, busy: entry.busy))
            .disabled(choice.needsValue && entry.value.isEmpty)
    }
}
