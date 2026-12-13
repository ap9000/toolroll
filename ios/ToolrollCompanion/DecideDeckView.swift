import SwiftUI
import UIKit
import ToolrollCompanionCore
import ToolrollShared
import ToolrollSharedUI

/// Native iPhone/iPad "Swipe to decide" deck over Needs-you items and Roadmap Inbox triage.
///
/// Mirrors the web deck and fail-closed `DecideDeckPolicy` rules:
/// - Native drag with horizontal lean + bookmark sliding out from behind the card (outlined while dragging,
///   solid when release decides; resisted with danger outline when blocked).
/// - Haptics on commit-threshold crossing, blocked bounce, undo, and completion.
/// - Top reason banner whenever a swipe can't decide.
/// - 4-second local Undo hold before sending; gated cards open the real passkey prompt instead.
/// - Arrows + count menu move between cards without answering.
/// - `accessibilityReduceMotion` disables drag transforms and presents explicit action buttons.
struct DecideDeckView: View {
    @Bindable var appState: CompanionAppState
    let onOpenTask: (String) -> Void
    var onDismiss: (() -> Void)? = nil

    @Environment(\.toolrollAppearance) private var appearance
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var holdState = DecideUndoHoldState()
    @State private var activeCardId: String?
    @State private var dragOffset: CGSize = .zero
    @State private var crossedSolid = false
    @State private var blockedFlash: (reason: String, danger: Bool)?
    @State private var remainingMs: Int = 0
    @State private var undoTask: Task<Void, Never>?
    @State private var flashTask: Task<Void, Never>?
    @State private var sendingLabel: String?
    @State private var statusMessage: String?
    @State private var errorMessage: String?

    @State private var notePrompt: (card: DecideCard, choice: DecideChoice)?
    @State private var noteText = ""
    @State private var noteBusy = false
    @State private var noteError: String?

    @State private var choicesPrompt: (card: DecideCard, choices: [DecideChoice])?

    private var deckLoad: Loadable<DecideDeckResponse> { appState.decideDeckState }

    private var visibleCards: [DecideCard] {
        holdState.visibleCards(from: deckLoad.value?.cards ?? [])
    }

    private var currentIndex: Int {
        guard !visibleCards.isEmpty else { return -1 }
        if let activeCardId, let idx = visibleCards.firstIndex(where: { $0.id == activeCardId }) {
            return idx
        }
        return 0
    }

    private var currentCard: DecideCard? {
        guard currentIndex >= 0, currentIndex < visibleCards.count else { return nil }
        return visibleCards[currentIndex]
    }

    private var activeBookmark: DecideDragBookmark? {
        guard !reduceMotion, let card = currentCard, dragOffset != .zero else { return nil }
        return DecideDeckPolicy.bookmark(card: card, dx: dragOffset.width, dy: dragOffset.height)
    }

    private var reasonBanner: (text: String, danger: Bool)? {
        if let reason = activeBookmark?.reason {
            return (reason, activeBookmark?.blocked == true)
        }
        if let blockedFlash {
            return (blockedFlash.reason, blockedFlash.danger)
        }
        if let card = currentCard, !card.swipeAllowed, let reason = card.reason {
            let danger = card.blockCode == "destructive" || card.blockCode == "security-finding"
            return (reason, danger)
        }
        return nil
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                topBar

                if let banner = reasonBanner {
                    reasonBannerView(text: banner.text, danger: banner.danger)
                }

                if let held = holdState.held {
                    undoBar(held: held)
                }

                if let errorMessage {
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.circle")
                            .foregroundStyle(ToolrollTheme.danger)
                        Text(errorMessage)
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.dangerInk)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ToolrollTheme.dangerSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .accessibilityIdentifier("deck.error")
                }

                if let sendingLabel {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Sending: \(sendingLabel)…")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                } else if let statusMessage, holdState.held == nil {
                    Text(statusMessage)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                        .accessibilityIdentifier("deck.status")
                }

                if deckLoad.isLoading && deckLoad.value == nil {
                    ProgressView("Loading decisions…")
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 60)
                } else if let failure = deckLoad.failure, deckLoad.value == nil {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(failure)
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.body)
                        Button("Try again") {
                            Task { await appState.loadDecideDeck() }
                        }
                        .buttonStyle(.bordered)
                    }
                    .padding(16)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                } else if let card = currentCard {
                    cardStage(card: card)
                } else {
                    emptyState
                }
            }
            .padding(.horizontal, 18)
            .padding(.top, 12)
            .padding(.bottom, 32)
            .frame(maxWidth: 580)
            .frame(maxWidth: .infinity)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .navigationTitle("Swipe to decide")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let onDismiss {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { onDismiss() }
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await appState.loadDecideDeck() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .accessibilityLabel("Refresh deck")
            }
        }
        .task(id: "\(appState.refreshTick)#\(appState.isDemoMode)") {
            await appState.loadDecideDeck()
        }
        .onChange(of: appState.liveWorkTick) { _, _ in
            guard appState.canAutoRefresh else { return }
            Task { await appState.loadDecideDeck(quiet: true) }
        }
        .onDisappear {
            undoTask?.cancel()
            flashTask?.cancel()
        }
        .sheet(isPresented: Binding(
            get: { notePrompt != nil },
            set: { if !$0, !noteBusy { notePrompt = nil } }
        )) {
            if let prompt = notePrompt {
                sendBackSheet(card: prompt.card, choice: prompt.choice)
            }
        }
        .sheet(isPresented: Binding(
            get: { choicesPrompt != nil },
            set: { if !$0 { choicesPrompt = nil } }
        )) {
            if let prompt = choicesPrompt {
                otherChoicesSheet(card: prompt.card, choices: prompt.choices)
            }
        }
    }

    // MARK: - Top Navigation Bar (Arrows + Count Menu)

    private var topBar: some View {
        HStack(spacing: 8) {
            Button {
                stepCard(-1)
            } label: {
                Image(systemName: "chevron.left")
                    .font(.subheadline.weight(.semibold))
                    .frame(minWidth: 36, minHeight: 36)
            }
            .buttonStyle(.plain)
            .foregroundStyle(visibleCards.count > 1 ? ToolrollTheme.ink : ToolrollTheme.subtle)
            .disabled(visibleCards.count <= 1)
            .accessibilityLabel("Previous card")
            .accessibilityIdentifier("deck.prev")

            Menu {
                ForEach(Array(visibleCards.enumerated()), id: \.element.id) { index, card in
                    Button {
                        blockedFlash = nil
                        activeCardId = card.id
                    } label: {
                        HStack {
                            Text("\(index + 1). \(card.chip) · \(card.title)")
                            if card.id == currentCard?.id {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
            } label: {
                Text(visibleCards.isEmpty ? "0 / 0" : "\(currentIndex + 1) / \(visibleCards.count)")
                    .font(.footnote.monospacedDigit().weight(.medium))
                    .foregroundStyle(ToolrollTheme.ink)
                    .padding(.horizontal, 12)
                    .frame(minHeight: 36)
                    .background(ToolrollTheme.raised, in: Capsule())
            }
            .disabled(visibleCards.isEmpty)
            .accessibilityLabel(visibleCards.isEmpty ? "0 of 0 cards" : "Card \(currentIndex + 1) of \(visibleCards.count)")
            .accessibilityIdentifier("deck.count")

            Button {
                stepCard(1)
            } label: {
                Image(systemName: "chevron.right")
                    .font(.subheadline.weight(.semibold))
                    .frame(minWidth: 36, minHeight: 36)
            }
            .buttonStyle(.plain)
            .foregroundStyle(visibleCards.count > 1 ? ToolrollTheme.ink : ToolrollTheme.subtle)
            .disabled(visibleCards.count <= 1)
            .accessibilityLabel("Next card")
            .accessibilityIdentifier("deck.next")

            Spacer(minLength: 8)

            if let card = currentCard, let taskId = card.taskId {
                Button("Open card") {
                    onOpenTask(taskId)
                }
                .font(.footnote.weight(.medium))
                .foregroundStyle(ToolrollTheme.ink)
                .frame(minHeight: 36)
                .accessibilityIdentifier("deck.openCard")
            }
        }
    }

    // MARK: - Top Reason Banner

    private func reasonBannerView(text: String, danger: Bool) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: danger ? "exclamationmark.triangle" : "info.circle")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(danger ? ToolrollTheme.danger : ToolrollTheme.ink)
                .padding(.top, 2)
            Text(text)
                .font(.footnote)
                .foregroundStyle(danger ? ToolrollTheme.dangerInk : ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            danger ? ToolrollTheme.dangerSoft : ToolrollTheme.raised,
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
        )
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(danger ? ToolrollTheme.danger : ToolrollTheme.border, lineWidth: 1)
        }
        .accessibilityIdentifier("deck.reason")
    }

    // MARK: - 4-Second Undo Bar

    private func undoBar(held: DecideUndoHoldState.HeldAct) -> some View {
        let windowMs = max(1, deckLoad.value?.undoWindowMs ?? DecideDeckPolicy.defaultUndoWindowMs)
        let seconds = max(1, Int(ceil(Double(remainingMs) / 1000.0)))
        let fraction = min(1.0, max(0.0, Double(remainingMs) / Double(windowMs)))

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(held.choice.label) · \(held.card.title)")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.ink)
                        .lineLimit(1)
                    Text("Sending in \(seconds)s")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(ToolrollTheme.muted)
                }
                Spacer(minLength: 8)
                Button("Undo") {
                    undoHeldAct()
                }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .padding(.horizontal, 12)
                .frame(minHeight: 36)
                .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .strokeBorder(ToolrollTheme.controlLine, lineWidth: 1)
                }
                .accessibilityIdentifier("deck.undo")
            }

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(ToolrollTheme.hairline)
                    Capsule()
                        .fill(appearance.signal)
                        .frame(width: geo.size.width * fraction)
                }
            }
            .frame(height: 3)
        }
        .padding(12)
        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(ToolrollTheme.ink, lineWidth: 1)
        }
        .accessibilityIdentifier("deck.undoBar")
    }

    // MARK: - Card Stage + Sliding Bookmarks

    private func cardStage(card: DecideCard) -> some View {
        ZStack {
            if visibleCards.count > 1 && !reduceMotion {
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(ToolrollTheme.raised)
                    .overlay {
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(ToolrollTheme.border, lineWidth: 1)
                    }
                    .padding(.horizontal, 10)
                    .offset(y: 10)
                    .accessibilityHidden(true)
            }

            if !reduceMotion, let bookmark = activeBookmark {
                bookmarkPill(bookmark)
                    .frame(
                        maxWidth: .infinity,
                        maxHeight: .infinity,
                        alignment: bookmark.direction == .right ? .leading : bookmark.direction == .left ? .trailing : .bottom
                    )
                    .padding(.horizontal, 8)
                    .padding(.bottom, 6)
                    .accessibilityHidden(true)
            }

            cardSurface(card: card)
                .offset(
                    x: reduceMotion ? 0 : dragOffset.width,
                    y: reduceMotion ? 0 : (card.upChoice != nil ? min(24, max(-140, dragOffset.height)) : min(18, max(-18, dragOffset.height * 0.15)))
                )
                .rotationEffect(reduceMotion ? .zero : .degrees(min(12, max(-12, dragOffset.width / 18))))
                .gesture(reduceMotion ? nil : dragGesture(for: card))
        }
        .padding(.vertical, reduceMotion ? 4 : 18)
    }

    private func bookmarkPill(_ bookmark: DecideDragBookmark) -> some View {
        let fg: Color = bookmark.blocked
            ? ToolrollTheme.danger
            : (bookmark.solid ? appearance.onSignal : ToolrollTheme.ink)
        let bg: Color = bookmark.blocked
            ? ToolrollTheme.dangerSoft
            : (bookmark.solid ? appearance.signal : ToolrollTheme.surface)
        let stroke: Color = bookmark.blocked ? ToolrollTheme.danger : appearance.signal

        return Text(bookmark.label)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(fg)
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(bg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(stroke, lineWidth: 1.5)
            }
            .opacity(0.35 + bookmark.progress * 0.65)
            .animation(.easeOut(duration: 0.12), value: bookmark.solid)
    }

    private func cardSurface(card: DecideCard) -> some View {
        let leftLabel: String? = card.otherChoices.count > 1 ? "Choices…" : card.otherChoices.first?.label
        let meta = [card.project, card.age].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                statusView(word: card.chip, tone: card.chipTone)
                if card.source == "roadmap" {
                    Text("Roadmap")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(ToolrollTheme.neutralInk)
                }
                if !meta.isEmpty {
                    Text(meta)
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(1)
                }
            }

            Text(verbatim: card.title)
                .font(.title3.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let summary = card.summary, !summary.isEmpty {
                Text(verbatim: summary)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.body)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let quote = card.agentQuote {
                let byLine = (quote.count ?? 1) > 1
                    ? "\(quote.attribution) (\(quote.count ?? 1) reports)"
                    : quote.attribution
                HStack(alignment: .top, spacing: 8) {
                    Rectangle()
                        .fill(ToolrollTheme.hairline)
                        .frame(width: 2)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: byLine)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(ToolrollTheme.muted)
                        Text(verbatim: quote.text)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }

            if !card.facts.isEmpty {
                FlowFactsRow(facts: card.facts)
            }

            if !card.caveats.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(card.caveats, id: \.self) { caveat in
                        Text(caveat)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.ink)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    }
                }
            }

            Divider().overlay(ToolrollTheme.hairline)

            if card.kind == "question" {
                DeckAnswers(card: card, open: {
                    if let taskId = card.taskId { onOpenTask(taskId) }
                }) { choice in
                    guard currentCard == card else { return }
                    applyIntent(card: card, intent: DecideDeckPolicy.evaluateChoice(card: card, choice: choice))
                }
            } else {
                // Explicit buttons: accessible at all times and primary controls under Reduce Motion.
                HStack(spacing: 10) {
                    if let leftLabel {
                        Button(leftLabel) {
                            triggerDirection(card: card, direction: .left)
                        }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(ToolrollTheme.ink)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 44)
                        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(ToolrollTheme.controlLine, lineWidth: 1)
                        }
                        .accessibilityIdentifier("deck.act.left")
                    }

                    if let upChoice = card.upChoice {
                        Button(upChoice.label) {
                            triggerDirection(card: card, direction: .up)
                        }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(ToolrollTheme.ink)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 44)
                        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .strokeBorder(ToolrollTheme.controlLine, lineWidth: 1)
                        }
                        .accessibilityIdentifier("deck.act.up")
                    }

                    Spacer(minLength: 4)

                    if let main = card.mainChoice {
                        let isPasskey = main.blockCode == "auth-required" && (main.opensPrompt == "passkey" || main.requiresAuth == "passkey")
                        let canTrigger = (main.swipeAllowed && !main.destructive) || isPasskey
                        if canTrigger {
                            Button(isPasskey ? "\(main.label) (passkey)" : main.label) {
                                triggerDirection(card: card, direction: .right)
                            }
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(appearance.onSignal)
                            .padding(.horizontal, 16)
                            .frame(minHeight: 44)
                            .background(appearance.signal, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .accessibilityIdentifier("deck.act.main")
                        } else if let taskId = card.taskId {
                            Button("Open card") {
                                onOpenTask(taskId)
                            }
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(ToolrollTheme.ink)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 44)
                            .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            .overlay {
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .strokeBorder(ToolrollTheme.controlLine, lineWidth: 1)
                            }
                            .accessibilityIdentifier("deck.act.open")
                        }
                    }
                }

                if !reduceMotion {
                    HStack(spacing: 12) {
                        if let leftLabel { Text("← \(leftLabel)") }
                        if let up = card.upChoice { Text("↑ \(up.label)") }
                        Spacer(minLength: 4)
                        if let main = card.mainChoice {
                            Text("→ \(main.label)")
                        }
                    }
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.muted)
                    .accessibilityHidden(true)
                }
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(ToolrollTheme.border, lineWidth: 1)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("deck.card.\(card.id)")
    }

    @ViewBuilder
    private func statusView(word: String, tone: String) -> some View {
        let state: WorkTone = switch tone {
        case "needs", "ask": .needs
        case "failed": .failed
        case "done": .done
        case "live": .live
        default: .neutral
        }
        StatusLabel(word: word, tone: state)
    }

    private var emptyState: some View {
        VStack(spacing: 10) {
            Text("Nothing waiting to decide.")
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
            Text(holdState.held != nil ? "Waiting to finish your last swipe." : "Needs-you items and Roadmap Inbox triage appear here.")
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
                .multilineTextAlignment(.center)
        }
        .padding(28)
        .frame(maxWidth: .infinity)
        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(ToolrollTheme.border, lineWidth: 1)
        }
        .accessibilityIdentifier("deck.empty")
    }

    // MARK: - Sheets

    private func sendBackSheet(card: DecideCard, choice: DecideChoice) -> some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                Text(card.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(ToolrollTheme.muted)

                Text("What should change?")
                    .font(.headline)
                    .foregroundStyle(ToolrollTheme.ink)

                TextEditor(text: $noteText)
                    .font(.body)
                    .frame(minHeight: 120)
                    .padding(8)
                    .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(ToolrollTheme.controlLine, lineWidth: 1)
                    }
                    .accessibilityLabel("What should change?")
                    .accessibilityIdentifier("deck.note.input")

                if let noteError {
                    Text(noteError)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.danger)
                }

                Spacer()
            }
            .padding(20)
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .navigationTitle(choice.label)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { notePrompt = nil }
                        .disabled(noteBusy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(noteBusy ? "Sending…" : choice.label) {
                        Task { await submitNote(card: card, choice: choice) }
                    }
                    .disabled(noteBusy || noteText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("deck.note.submit")
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func otherChoicesSheet(card: DecideCard, choices: [DecideChoice]) -> some View {
        NavigationStack {
            List {
                ForEach(choices, id: \.id) { choice in
                    let allowed = choice.swipeAllowed && !choice.destructive
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(choice.label)
                                .font(.body.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.ink)
                            Spacer()
                            if allowed {
                                Button(choice.label) {
                                    choicesPrompt = nil
                                    applyIntent(card: card, intent: DecideDeckPolicy.evaluateChoice(card: card, choice: choice))
                                }
                                .buttonStyle(.bordered)
                            } else if let taskId = card.taskId {
                                Button("Open card") {
                                    choicesPrompt = nil
                                    onOpenTask(taskId)
                                }
                                .buttonStyle(.bordered)
                            }
                        }
                        if let consequence = choice.consequence, !consequence.isEmpty {
                            Text(consequence)
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.muted)
                        }
                        if !allowed, let reason = choice.reason {
                            Text(reason)
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.danger)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
            .navigationTitle("Other choices")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { choicesPrompt = nil }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    // MARK: - Drag Gesture & Actions

    private func dragGesture(for card: DecideCard) -> some Gesture {
        DragGesture(minimumDistance: 12)
            .onChanged { value in
                var dx = value.translation.width
                var dy = value.translation.height
                let probe = DecideDeckPolicy.bookmark(card: card, dx: dx, dy: dy)
                if probe?.blocked == true {
                    if abs(dx) > 40 { dx = (dx >= 0 ? 1 : -1) * (40 + (abs(dx) - 40) * 0.35) }
                    if abs(dy) > 40 { dy = (dy >= 0 ? 1 : -1) * (40 + (abs(dy) - 40) * 0.35) }
                }
                dragOffset = CGSize(width: dx, height: dy)
                let nowSolid = probe?.solid == true && probe?.blocked == false
                if nowSolid && !crossedSolid {
                    crossedSolid = true
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                } else if !nowSolid {
                    crossedSolid = false
                }
            }
            .onEnded { _ in
                let final = dragOffset
                crossedSolid = false
                withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                    dragOffset = .zero
                }
                guard let bookmark = DecideDeckPolicy.bookmark(card: card, dx: final.width, dy: final.height) else {
                    return
                }
                if bookmark.blocked && bookmark.progress >= 0.45 {
                    triggerDirection(card: card, direction: bookmark.direction)
                    return
                }
                if bookmark.solid {
                    triggerDirection(card: card, direction: bookmark.direction)
                }
            }
    }

    private func triggerDirection(card: DecideCard, direction: DecideSwipeDirection) {
        applyIntent(card: card, intent: DecideDeckPolicy.resolveIntent(card: card, direction: direction))
    }

    private func applyIntent(card: DecideCard, intent: DecideSwipeIntent) {
        switch intent {
        case .none:
            return
        case .blocked(let reason, let danger):
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
            flashBlocked(reason: reason, danger: danger)
        case .openCard(_, let reason):
            flashBlocked(reason: reason, danger: false)
            if let taskId = card.taskId { onOpenTask(taskId) }
        case .menu(let choices):
            choicesPrompt = (card, choices)
        case .note(let choice):
            noteText = ""
            noteError = nil
            notePrompt = (card, choice)
        case .passkey(let choice, let reason):
            // Gated card: open the real passkey prompt immediately (never silent, never bypassed!).
            flashBlocked(reason: reason, danger: false)
            Task {
                sendingLabel = "\(choice.label) · \(card.title)"
                errorMessage = nil
                let outcome = await appState.executeDeckChoice(card: card, choice: choice, idempotencyKey: UUID().uuidString)
                sendingLabel = nil
                if outcome.ok {
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    statusMessage = outcome.message
                    holdState.restoreAfterFailure(cardId: card.id)
                } else {
                    UINotificationFeedbackGenerator().notificationOccurred(.error)
                    errorMessage = outcome.message
                }
            }
        case .commit(let choice):
            enqueueUndo(card: card, choice: choice)
        }
    }

    private func enqueueUndo(card: DecideCard, choice: DecideChoice) {
        errorMessage = nil
        blockedFlash = nil
        statusMessage = nil
        let windowMs = deckLoad.value?.undoWindowMs ?? DecideDeckPolicy.defaultUndoWindowMs

        let nextId = nextCardId(afterRemoving: card.id)
        if let flushed = holdState.enqueue(card: card, choice: choice, idempotencyKey: UUID().uuidString, now: Date(), windowMs: windowMs) {
            Task { await commitHeldAct(flushed) }
        }
        activeCardId = nextId
        remainingMs = windowMs
        UIImpactFeedbackGenerator(style: .light).impactOccurred()

        undoTask?.cancel()
        undoTask = Task {
            while !Task.isCancelled {
                if let current = holdState.held {
                    let left = Int(max(0, current.expiresAt.timeIntervalSinceNow * 1000))
                    remainingMs = left
                    if left <= 0 {
                        if let expired = holdState.takeExpired(now: Date()) {
                            await commitHeldAct(expired)
                        }
                        return
                    }
                } else {
                    return
                }
                try? await Task.sleep(for: .milliseconds(100))
            }
        }
    }

    private func undoHeldAct() {
        undoTask?.cancel()
        undoTask = nil
        remainingMs = 0
        if let restored = holdState.undo() {
            activeCardId = restored.card.id
            statusMessage = "Undid \(restored.choice.label). Nothing was sent."
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        }
    }

    private func commitHeldAct(_ held: DecideUndoHoldState.HeldAct) async {
        sendingLabel = "\(held.choice.label) · \(held.card.title)"
        errorMessage = nil
        let outcome = await appState.executeDeckChoice(card: held.card, choice: held.choice, idempotencyKey: held.idempotencyKey)
        sendingLabel = nil
        if outcome.ok {
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            statusMessage = outcome.message
        } else {
            UINotificationFeedbackGenerator().notificationOccurred(.error)
            holdState.restoreAfterFailure(cardId: held.card.id)
            activeCardId = held.card.id
            errorMessage = outcome.message
        }
    }

    private func submitNote(card: DecideCard, choice: DecideChoice) async {
        let clean = noteText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { noteError = "Write a short note explaining what should change."; return }
        noteBusy = true
        noteError = nil
        let outcome = await appState.executeDeckChoice(card: card, choice: choice, idempotencyKey: UUID().uuidString, note: clean)
        noteBusy = false
        if outcome.ok {
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            notePrompt = nil
            noteText = ""
            statusMessage = outcome.message
        } else {
            noteError = outcome.message
        }
    }

    private func stepCard(_ delta: Int) {
        guard visibleCards.count > 1, currentIndex >= 0 else { return }
        let next = (currentIndex + delta + visibleCards.count) % visibleCards.count
        blockedFlash = nil
        activeCardId = visibleCards[next].id
        UISelectionFeedbackGenerator().selectionChanged()
    }

    private func nextCardId(afterRemoving cardId: String) -> String? {
        let remaining = visibleCards.filter { $0.id != cardId }
        guard !remaining.isEmpty else { return nil }
        let idx = visibleCards.firstIndex(where: { $0.id == cardId }) ?? 0
        return remaining[min(idx, remaining.count - 1)].id
    }

    private func flashBlocked(reason: String, danger: Bool) {
        blockedFlash = (reason, danger)
        flashTask?.cancel()
        flashTask = Task {
            try? await Task.sleep(for: .seconds(3.5))
            if !Task.isCancelled { blockedFlash = nil }
        }
    }
}

private struct FlowFactsRow: View {
    let facts: [String]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(facts, id: \.self) { fact in
                    Text(fact)
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.neutralInk)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(ToolrollTheme.neutralSoft, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
            }
        }
    }
}
