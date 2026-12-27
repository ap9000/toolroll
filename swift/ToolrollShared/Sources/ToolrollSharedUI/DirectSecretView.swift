import SwiftUI
import ToolrollShared

public struct DirectSecretView: View {
    let card: DirectChatSecretCard
    let turn: String
    let session: AnyHashable
    let read: AnyHashable?
    let enabled: Bool
    let refresh: @MainActor () async -> Void
    let send: @MainActor (@MainActor () throws -> [String: String]) async throws -> Void
    @State private var entry: DirectSecretEntry
    @State private var checking = false
    @FocusState private var editing: Bool
    @Environment(\.undoManager) private var undoManager
    @State private var suspendedUndo: UndoManager?
    @FocusState private var receiptFocused: Bool
    @AccessibilityFocusState private var spoken: Bool
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var phase
    @Environment(\.toolrollThemeColors) private var colors

    /// The Mac's window color is the chat's own paper, which would leave the field with no visible edge.
    private var cardFill: Color {
        #if os(macOS)
        colors.surfaceField
        #else
        colors.surfaceWindow
        #endif
    }

    /// `session` is the connection the answer would go over: a new one wipes what was typed. `read` identifies the
    /// latest confirmed read of this chat, or nil while there is none: it settles an answer nobody heard back about.
    public init(card: DirectChatSecretCard, turn: String, session: AnyHashable, read: AnyHashable?, enabled: Bool,
                refresh: @escaping @MainActor () async -> Void,
                send: @escaping @MainActor (@MainActor () throws -> [String: String]) async throws -> Void) {
        self.init(card: card, turn: turn, session: session, read: read, enabled: enabled, entry: DirectSecretEntry(),
                  refresh: refresh, send: send)
    }

    init(card: DirectChatSecretCard, turn: String = "", session: AnyHashable = 0, read: AnyHashable? = nil, enabled: Bool = true,
         entry: DirectSecretEntry, refresh: @escaping @MainActor () async -> Void = {},
         send: @escaping @MainActor (@MainActor () throws -> [String: String]) async throws -> Void = { _ in }) {
        self.card = card
        self.turn = turn
        self.session = session
        self.read = read
        self.enabled = enabled
        self.refresh = refresh
        self.send = send
        _entry = State(initialValue: entry)
    }

    private var outcome: String? { entry.result ?? card.result }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            if let outcome {
                (Text(verbatim: card.name).monospaced() + Text(verbatim: " · " + outcome))
                    .font(.callout).lineLimit(typeSize.isAccessibilitySize ? nil : 1).truncationMode(.middle)
                    .focusable().focused($receiptFocused).accessibilityFocused($spoken)
                if entry.problem == .recorded { message(.recorded) }
            } else {
                Group {
                    if entry.unconfirmed || entry.problem == .recorded {
                        unsettled
                    } else if let choice = card.choice(entry.selected) {
                        question(choice).disabled(!enabled || entry.busy)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(DesignTokens.spaceMd)
                .background(cardFill, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd))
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
        .onChange(of: entry.problem) { _, problem in
            if let problem, outcome == nil { AccessibilityNotification.Announcement(problem.rawValue).post() }
        }
        .onChange(of: card) { last, next in
            entry.clear()
            // A save the Mac had started ended without an answer.
            if last.result != nil && next.result == nil { entry.reopen() }
        }
        .onChange(of: read) { _, next in if next != nil && card.result == nil { entry.reopen() } }
        .onChange(of: session) { _, _ in entry.leave() }
        .onChange(of: enabled) { _, allowed in if !allowed && !covered { entry.clear() } }
        .onChange(of: phase) { _, next in if next == .background { leave() } }
        .onDisappear { leave() }
        #if os(macOS)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.willResignActiveNotification)) { _ in leave() }
        #else
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in leave() }
        #endif
    }

    /// iPhone only: a system sheet or Notification Center is over the app. The field is hidden, and leaving wipes it.
    private var covered: Bool {
        #if os(iOS)
        phase == .inactive
        #else
        false
        #endif
    }

    private func restoreUndo() {
        suspendedUndo?.enableUndoRegistration()
        suspendedUndo = nil
    }

    private func leave() {
        editing = false
        restoreUndo()
        entry.leave()
    }

    private func submit(_ choice: DirectSecretChoice) {
        guard enabled else { return }
        entry.start(choice, card: card, turn: turn, send: send)
    }

    @ViewBuilder private var heading: some View {
        Text(verbatim: card.label).font(.headline)
        Text(verbatim: card.name).font(.callout.monospaced()).foregroundStyle(.secondary)
    }

    private func message(_ problem: DirectSecretFailure) -> some View {
        Text(verbatim: problem.rawValue).font(.callout).fixedSize(horizontal: false, vertical: true)
    }

    private var unsettled: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            heading
            if let problem = entry.problem { message(problem) }
            if entry.unconfirmed {
                Button("Check again") {
                    checking = true
                    Task { @MainActor in
                        await refresh()
                        checking = false
                    }
                }
                .buttonStyle(ThemeButtonStyle(expand: false, busy: checking))
                .disabled(checking)
            }
        }
    }

    private func question(_ choice: DirectSecretChoice) -> some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            heading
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
                    .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm))
                    #if os(iOS)
                    .opacity(phase == .active ? 1 : 0)
                    #endif
                    .onSubmit { submit(choice) }
            }
            if let problem = entry.problem { message(problem) }
            #if os(iOS)
            // The menu picker's own label is cut off at the largest text sizes. This one wraps.
            Menu { destinations(choice) } label: {
                HStack(spacing: DesignTokens.spaceXs) {
                    Text(verbatim: choice.title).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    Image(systemName: "chevron.up.chevron.down").imageScale(.small)
                }
                .frame(minHeight: DesignTokens.targetTouch)
                .contentShape(Rectangle())
            }
            .accessibilityLabel(Text("Destination")).accessibilityValue(Text(verbatim: choice.title))
            #else
            destinations(choice).labelsHidden().pickerStyle(.menu)
            #endif
            ViewThatFits(in: .horizontal) {
                HStack { buttons(choice) }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading) { buttons(choice) }
            }
        }
    }

    private func destinations(_ choice: DirectSecretChoice) -> some View {
        Picker("Destination", selection: Binding(get: { choice.id }, set: { entry.select($0) })) {
            ForEach(card.choices) { item in Text(verbatim: item.title).tag(item.id) }
        }
    }

    @ViewBuilder private func buttons(_ choice: DirectSecretChoice) -> some View {
        let declining = entry.sending == DirectSecretChoice.decline.id
        Button("Not now") { submit(.decline) }
            .buttonStyle(ThemeButtonStyle(.secondary, plain: true, expand: false, busy: declining))
        Button(choice.needsValue ? "Save securely" : "Continue") { submit(choice) }
            .buttonStyle(ThemeButtonStyle(expand: false, busy: entry.busy && !declining))
            .disabled(choice.needsValue && entry.value.isEmpty)
    }
}
