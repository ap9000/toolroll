import SwiftUI
import ToolrollShared

public struct DirectSecretView: View {
    let card: DirectChatSecretCard
    let turn: String
    let session: AnyHashable
    let read: AnyHashable?
    let enabled: Bool
    private let mine: Bool
    let refresh: @MainActor () async -> Void
    private let choices: OnePasswordList.Load?
    let send: @MainActor (@MainActor () throws -> [String: String]) async throws -> Void
    @State private var entry: DirectSecretEntry
    @State private var checking = false
    /// A card just opened here hasn't put its person in the field yet.
    @State private var waiting = true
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
    /// `opened`: what a card its person just opened here starts with. The place to type is then ready for them.
    /// `choices`: asks the Mac for the names in 1Password, or nil for a Mac that can't be asked.
    public init(card: DirectChatSecretCard, turn: String, session: AnyHashable, read: AnyHashable?, enabled: Bool,
                opened: DirectSecretEntry? = nil, refresh: @escaping @MainActor () async -> Void, choices: OnePasswordList.Load? = nil,
                send: @escaping @MainActor (@MainActor () throws -> [String: String]) async throws -> Void) {
        self.init(card: card, turn: turn, session: session, read: read, enabled: enabled, entry: opened ?? DirectSecretEntry(),
                  mine: opened != nil, refresh: refresh, choices: choices, send: send)
    }

    init(card: DirectChatSecretCard, turn: String = "", session: AnyHashable = 0, read: AnyHashable? = nil, enabled: Bool = true,
         entry: DirectSecretEntry, mine: Bool = false, refresh: @escaping @MainActor () async -> Void = {},
         choices: OnePasswordList.Load? = nil,
         send: @escaping @MainActor (@MainActor () throws -> [String: String]) async throws -> Void = { _ in }) {
        self.card = card
        self.turn = turn
        self.session = session
        self.read = read
        self.enabled = enabled
        self.mine = mine
        self.refresh = refresh
        self.choices = choices
        self.send = send
        _entry = State(initialValue: entry)
    }

    /// While an answer is on its way the card stays as it was when sent, whatever the Mac says of it meanwhile.
    private var asked: DirectChatSecretCard { entry.asked ?? card }
    private var outcome: String? { entry.result ?? asked.result }
    /// A card declined before it had a name keeps its label.
    private var title: Text { card.name.isEmpty ? Text(verbatim: card.label) : Text(verbatim: card.name).monospaced() }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            if let outcome {
                HStack(spacing: 8) {
                    Image(systemName: "lock.shield.fill")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(DesignTokens.textDone)
                        .accessibilityHidden(true)
                    (title + Text(verbatim: " · " + outcome))
                        .font(.callout).lineLimit(typeSize.isAccessibilitySize ? nil : 1).truncationMode(.middle)
                        .focusable().focused($receiptFocused).accessibilityFocused($spoken)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(cardFill, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                        .strokeBorder(Color.primary.opacity(0.09), lineWidth: 1)
                )
                if entry.problem == .recorded { message(.recorded) }
            } else {
                Group {
                    if entry.unconfirmed || entry.problem == .recorded {
                        unsettled
                    } else if let choice = entry.choice(for: asked) {
                        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                            Group { if choice == .naming { naming } else { question(choice) } }
                                .disabled(!enabled || entry.busy || entry.named)
                            if entry.waiting { wait }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(14)
                .background(cardFill, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                        .strokeBorder(Color.primary.opacity(0.10), lineWidth: 1)
                )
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
            if let next, !next.hasSuffix("…") {
                if voiceOver { spoken = true }
                else { receiptFocused = true }
            }
        }
        .onChange(of: entry.problem) { _, problem in
            if let problem, outcome == nil { AccessibilityNotification.Announcement(problem.words).post() }
        }
        .onChange(of: entry.waiting) { _, waiting in if waiting { AccessibilityNotification.Announcement(waitWords).post() } }
        .onChange(of: entry.stopped && entry.unconfirmed) { _, ended in if ended { check() } }
        .sheet(isPresented: Binding(get: { entry.list != nil }, set: { if !$0 { entry.list?.close() } })) {
            if let list = entry.list { OnePasswordView(list: list, waiting: waitWords) }
        }
        .onChange(of: card) { last, next in
            entry.clear()
            if let result = next.result { entry.answered(elsewhere: result) }
            // A save the Mac had started ended without an answer.
            if last.result != nil && next.result == nil { entry.reopen() }
            // Named here, it goes on with the value.
            if last.askName == true && next.askName != true && next.choice(nil)?.needsValue == true && entry.named {
                Task { @MainActor in editing = true }
            }
        }
        .onChange(of: enabled, initial: true) { _, allowed in
            guard allowed, mine, waiting else { return }
            waiting = false
            if entry.value.isEmpty, card.choice(nil).map({ $0.needsValue || $0 == .naming }) == true { editing = true }
        }
        .onChange(of: read) { _, next in if next != nil && card.result == nil { entry.reopen() } }
        .onChange(of: session) { _, _ in entry.leave() }
        .onChange(of: enabled) { _, allowed in if !allowed && !covered { entry.clear() } }
        .onChange(of: phase) { _, next in if next == .background { leave(behind: Self.staysInBackground) } }
        .onDisappear { leave() }
        #if os(macOS)
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.willResignActiveNotification)) { _ in leave(behind: true) }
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

    /// The Mac app goes on behind another one, and the one in front may be 1Password asking.
    private static var staysInBackground: Bool {
        #if os(macOS)
        true
        #else
        false
        #endif
    }

    private func leave(behind: Bool = false) {
        editing = false
        restoreUndo()
        entry.leave(behind: behind)
    }

    private func check() {
        checking = true
        Task { @MainActor in
            await refresh()
            checking = false
        }
    }

    private func submit(_ choice: DirectSecretChoice) {
        guard enabled else { return }
        entry.start(choice, card: card, turn: turn, send: send)
    }

    @ViewBuilder private var heading: some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "key.fill")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(DesignTokens.tintAction)
                .frame(width: 28, height: 28)
                .background(DesignTokens.tintAction.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: asked.label).font(.headline)
                if !asked.name.isEmpty {
                    Text(verbatim: asked.name)
                        .font(.caption.monospaced().weight(.medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                }
            }
        }
    }

    private func message(_ problem: DirectSecretFailure) -> some View {
        Text(verbatim: problem.words).font(.callout).fixedSize(horizontal: false, vertical: true)
    }

    private var unsettled: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            heading
            if let problem = entry.problem, !(entry.stopped && checking) { message(problem) }
            if entry.unconfirmed {
                Button("Check again", action: check)
                .buttonStyle(ThemeButtonStyle(expand: false, busy: checking))
                .disabled(checking)
            }
        }
    }

    private var naming: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Image(systemName: "key.fill")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(DesignTokens.tintAction)
                    .frame(width: 28, height: 28)
                    .background(DesignTokens.tintAction.opacity(0.14), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .accessibilityHidden(true)
                Text("Name the secret").font(.headline)
            }
            field(TextField("", text: $entry.name, prompt: Text(verbatim: "STRIPE_KEY")), icon: "tag")
                .focused($editing)
                .accessibilityLabel(Text("Name the secret"))
                .privacySensitive()
                #if os(iOS)
                .textInputAutocapitalization(.characters)
                #endif
                .onSubmit { submit(.naming) }
            if let problem = entry.problem { message(problem) }
            ViewThatFits(in: .horizontal) {
                HStack { buttons(.naming) }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading) { buttons(.naming) }
            }
        }
    }

    private func field(_ input: some View, icon: String = "lock") -> some View {
        HStack(spacing: 8) {
            Image(systemName: icon)
                .font(.caption.weight(.semibold))
                .foregroundStyle(editing ? DesignTokens.tintAction : .secondary)
                .accessibilityHidden(true)
            input
                .autocorrectionDisabled()
                #if os(iOS)
                .textContentType(nil)
                #endif
                .textFieldStyle(.plain)
        }
        #if os(iOS)
        .frame(minHeight: DesignTokens.targetTouch)
        #else
        .frame(minHeight: max(34, DesignTokens.targetDesktop))
        #endif
        .padding(.horizontal, 10)
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                .strokeBorder(editing ? DesignTokens.tintAction.opacity(0.7) : Color.primary.opacity(0.12), lineWidth: editing ? 1.5 : 1)
        )
        #if os(iOS)
        .opacity(phase == .active ? 1 : 0)
        #endif
    }

    private func question(_ choice: DirectSecretChoice) -> some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            heading
            if let why = asked.why { Text(verbatim: why).font(.callout).foregroundStyle(.secondary) }
            if choice.replacing { Text("This replaces the saved \(asked.name).").font(.callout) }
            if choice.id == "github", let repo = asked.github {
                Text("Save to \(repo) without sharing the value with the agent.").font(.callout)
            }
            if entry.picked != nil || (choice.id == "reuse" && asked.savedInOnePassword) {
                fromOnePassword
            } else if choice.needsValue {
                let revision = entry.revision
                field(SecureField("", text: Binding(get: { entry.value }, set: { if revision == entry.revision && !entry.busy { entry.value = $0 } }), prompt: Text("Enter secret value")))
                    .focused($editing)
                    .id(revision)
                    .accessibilityLabel(Text(verbatim: asked.label))
                    .privacySensitive()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                    .textSelection(.disabled)
                    .onSubmit { submit(choice) }
                if browses {
                    Button(action: browse) {
                        Label("Use 1Password", systemImage: "key.viewfinder")
                    }
                    .buttonStyle(ThemeButtonStyle(.secondary, plain: true, expand: false))
                }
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
            if !entry.waiting {
                ViewThatFits(in: .horizontal) {
                    HStack { buttons(choice) }.fixedSize(horizontal: true, vertical: false)
                    VStack(alignment: .leading) { buttons(choice) }
                }
            }
        }
    }

    private var browses: Bool { choices != nil && asked.onePassword != nil }
    private var waitWords: String { DirectSecretFailure.here(asked.onePassword ?? "Waiting for 1Password") }

    private func browse() {
        guard enabled, let choices else { return }
        editing = false
        entry.browse(choices)
    }

    /// What the card would use, in place of the field.
    private var fromOnePassword: some View {
        HStack(spacing: 10) {
            Image(systemName: "key.viewfinder")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(DesignTokens.tintAction)
                .accessibilityHidden(true)
            Text(verbatim: entry.picked?.name ?? "Saved item").privacySensitive()
                .font(.subheadline.weight(.medium))
                .fixedSize(horizontal: false, vertical: true)
                #if os(iOS)
                .opacity(phase == .active ? 1 : 0)
                #endif
            Spacer(minLength: 6)
            if !entry.waiting {
                HStack(spacing: 6) {
                    if browses { Button("Change", action: browse) }
                    if entry.picked != nil { Button("Clear") { entry.unpick(asked) } }
                }
                .buttonStyle(ThemeButtonStyle(.secondary, plain: true, expand: false))
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.09), lineWidth: 1)
        )
    }

    private var wait: some View {
        ViewThatFits(in: .horizontal) {
            HStack { waitParts }
            VStack(alignment: .leading) { waitParts }
        }
    }

    @ViewBuilder private var waitParts: some View {
        HStack {
            ProgressView().controlSize(.small)
            Text(verbatim: waitWords).font(.callout).foregroundStyle(.secondary)
        }
        Button("Cancel") { entry.stop() }.buttonStyle(ThemeButtonStyle(.secondary, plain: true, expand: false))
    }

    private func destinations(_ choice: DirectSecretChoice) -> some View {
        Picker("Destination", selection: Binding(get: { choice.id }, set: { entry.select($0) })) {
            ForEach(entry.choices(for: asked)) { item in Text(verbatim: item.title).tag(item.id) }
        }
    }

    @ViewBuilder private func buttons(_ choice: DirectSecretChoice) -> some View {
        let declining = entry.sending == DirectSecretChoice.decline.id
        Button("Not now") { submit(.decline) }
            .buttonStyle(ThemeButtonStyle(.secondary, plain: true, expand: false, busy: declining))
        Button(choice.needsValue ? "Save securely" : "Continue") { submit(choice) }
            .buttonStyle(ThemeButtonStyle(expand: false, busy: (entry.busy || entry.named) && !declining))
            .disabled(choice == .naming ? entry.name.isEmpty : choice.needsValue && entry.picked == nil && entry.value.isEmpty)
    }
}
