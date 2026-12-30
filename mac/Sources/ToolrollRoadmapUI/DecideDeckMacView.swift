import AppKit
import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

public struct DecideDeckMacView: View {
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollThemedSurfaces) private var themed
    @Environment(\.toolrollSecondary) private var muted
    @ObservedObject public var controller: DecideDeckController
    public var onOpenCard: ((DecideCard) -> Void)?

    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion
    private let still: Bool
    private var reduceMotion: Bool { systemReduceMotion || still }
    @State private var swipe = TrackpadSwipeAccumulator()
    @State private var noteDraft: String = ""
    @FocusState private var noteFocused: Bool

    private let proofClient: ToolrollClient?

    public init(controller: DecideDeckController, proofClient: ToolrollClient? = nil, still: Bool = false, onOpenCard: ((DecideCard) -> Void)? = nil) {
        self.controller = controller
        self.still = still
        self.proofClient = proofClient
        self.onOpenCard = onOpenCard
    }

    private var activePresentation: DecideCardPresentation? {
        guard let card = controller.currentCard else { return nil }
        return DecideCardPresentation.resolve(
            card: card,
            activeBanner: controller.reasonBanner,
            dragDirection: swipe.candidateDirection
        )
    }

    public var body: some View {
        let presentation = activePresentation
        let bannerText = presentation?.topBanner ?? controller.reasonBanner
        let bannerDismissible = presentation?.bannerDismissible ?? (controller.reasonBanner != nil)

        VStack(spacing: 0) {
            headerBar
            Divider().overlay(RoadmapColors.line)

            if let error = controller.loadError, !controller.cards.isEmpty {
                inlineReasonBanner(error, dismissible: false)
            }
            if let reason = bannerText {
                inlineReasonBanner(reason, dismissible: bannerDismissible)
            }
            if !controller.pendingCommits.isEmpty {
                inlineUndoQueueBar
            }
            if let sending = controller.sendingLabels.first {
                inlineStatusBar("Sending: \(sending)…", dismissible: false)
            } else if controller.pendingCommits.isEmpty, let status = controller.statusLine {
                inlineStatusBar(status, dismissible: true)
            }

            if let card = controller.currentCard, let presentation {
                GeometryReader { bounds in
                    ScrollView {
                        deckStage(card, presentation: presentation)
                            .frame(minHeight: bounds.size.height)
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .id(card.id)
                }
            } else {
                emptyDeckView
            }
        }
        .background(colors.surfaceWindow)
        .background(
            DecideDeckKeyMonitorView(
                onLeft: { _ = controller.triggerSwipe(.left) },
                onRight: { _ = controller.triggerSwipe(.right) },
                onUp: { _ = controller.triggerSwipe(.up) },
                onPrev: { controller.stepPrevious() },
                onNext: { controller.stepNext() },
                onUndo: { controller.undoHeldCommit() }
            )
            .frame(width: 0, height: 0)
        )
        .task(id: controller.sessionGeneration) {
            noteDraft = ""
            if controller.deck == nil && !controller.isLoading { await controller.reload() }
        }
        .onChange(of: controller.currentCard) { swipe.reset() }
        .onChange(of: controller.sessionGeneration) { swipe.reset() }
        .onChange(of: controller.notePrompt) { swipe.reset() }
        .onDisappear { swipe.reset() }
        .sheet(item: $controller.notePrompt) { prompt in
            notePromptSheet(prompt)
                .background { if themed { colors.surfaceWindow } }
        }
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            Text("Swipe to decide")
                .font(DesignTokens.typeTitle2)
                .foregroundStyle(RoadmapColors.ink)
                .accessibilityAddTraits(.isHeader)

            if !controller.cards.isEmpty {
                Menu("\(controller.currentIndex + 1) / \(controller.cards.count)") {
                    ForEach(Array(controller.cards.enumerated()), id: \.element.id) { idx, c in
                        Button("\(idx + 1). \(c.title)") {
                            controller.jumpTo(index: idx)
                        }
                    }
                    if controller.hasMoreCursor, let pageLabel = controller.paginationLabel {
                        Divider()
                        Button(controller.isLoadingMore ? "Loading more…" : "Load more (\(pageLabel))") {
                            Task { await controller.loadMore() }
                        }
                        .disabled(controller.isLoadingMore)
                    }
                }
                .menuStyle(.borderlessButton)
                .font(.system(size: 12))
                .monospacedDigit()
                .accessibilityLabel("Card \(controller.currentIndex + 1) of \(controller.cards.count)")
            }

            if let pageLabel = controller.paginationLabel {
                Text(pageLabel)
                    .font(.system(size: 11.5))
                    .foregroundStyle(muted)
            }

            if controller.hasMoreCursor {
                Button(controller.isLoadingMore ? "Loading…" : "Load more") {
                    Task { await controller.loadMore() }
                }
                .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
                .disabled(controller.isLoadingMore)
            }

            Spacer()

            HStack(spacing: 4) {
                Button { controller.stepPrevious() } label: {
                    Image(systemName: "chevron.left")
                }
                .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                .disabled(controller.cards.count < 2)
                .accessibilityLabel("Previous card")
                .help("Previous card ([)")

                Button { controller.stepNext() } label: {
                    Image(systemName: "chevron.right")
                }
                .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                .disabled(controller.cards.count < 2 && !controller.hasMoreCursor)
                .accessibilityLabel("Next card")
                .help("Next card (])")
            }

            Button {
                Task { await controller.reload() }
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
            .accessibilityLabel("Refresh deck")
            .help("Refresh deck")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(colors.surfaceCell)
    }

    private func inlineReasonBanner(_ reason: String, dismissible: Bool) -> some View {
        HStack(spacing: 8) {
            Text(reason)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(RoadmapColors.ink)
            Spacer()
            if dismissible {
                Button {
                    controller.reasonBanner = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss notice")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(colors.surfaceCell)
        .overlay(alignment: .bottom) { Divider().overlay(RoadmapColors.line) }
    }

    private var inlineUndoQueueBar: some View {
        TimelineView(.periodic(from: .now, by: 0.25)) { context in
            let reversed = Array(controller.pendingCommits.reversed())
            VStack(spacing: 0) {
                ForEach(Array(reversed.enumerated()), id: \.element.id) { idx, item in
                    let secs = max(1, Int(ceil(item.remainingSeconds(at: context.date))))
                    HStack(spacing: 8) {
                        Text("\(item.choice.label) · \(item.card.title) · Sending in \(secs)s")
                            .monospacedDigit()
                            .font(.system(size: 12))
                            .foregroundStyle(RoadmapColors.ink)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Spacer()
                        Button(idx == 0 ? "Undo (⌘Z)" : "Undo") {
                            _ = controller.undoHeldCommit(id: item.id)
                        }
                        .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .background(colors.surfaceRaised)
                    .overlay(alignment: .bottom) { Divider().overlay(RoadmapColors.line) }
                }
            }
        }
    }

    private func inlineStatusBar(_ status: String, dismissible: Bool) -> some View {
        HStack(spacing: 8) {
            Text(status)
                .font(.system(size: 12))
                .foregroundStyle(RoadmapColors.ink)
            Spacer()
            if dismissible {
                Button {
                    controller.statusLine = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 9.5, weight: .semibold))
                        .foregroundStyle(muted)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss status")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(colors.surfaceRaised)
        .overlay(alignment: .bottom) { Divider().overlay(RoadmapColors.line) }
    }

    private func reviewLabel(_ card: DecideCard) -> String? {
        if card.mainChoice?.actKind == "approve-plan" { return "Review plan" }
        if card.mainChoice?.actKind == "accept-result", controller.requiresResultConfirmation() { return "Review result" }
        return nil
    }

    private func primaryLabel(_ card: DecideCard) -> String {
        reviewLabel(card) ?? card.mainChoice?.label ?? "Open card"
    }

    private func deckStage(_ card: DecideCard, presentation: DecideCardPresentation) -> some View {
        let offset = reduceMotion ? 0 : swipe.clampedOffset
        let progress = swipe.progress
        let dir = swipe.candidateDirection
        let verdict = dir.map { DecideDeckPolicy.evaluate(card: card, direction: $0) }
        let committed = progress >= 1.0 && (verdict?.allowed ?? false)
        let displayedOffset = offset * ((verdict?.allowed ?? true) ? 1.0 : 0.25)

        return VStack(spacing: 16) {
            Spacer(minLength: 8)

            ZStack {
                if let dir {
                    slidingBookmark(card: card, direction: dir, allowed: verdict?.allowed ?? false, committed: committed)
                        .frame(maxWidth: 560)
                }

                cardSurface(card, presentation: presentation)
                    .frame(maxWidth: 560)
                    .offset(x: displayedOffset)
                    .overlay(
                        TrackpadSwipeCaptureView { phase, dx, dy, isMomentum in
                            guard !isMomentum, controller.currentCard == card, controller.notePrompt == nil else { return }
                            var next = swipe
                            let fired = next.record(card: card, session: controller.sessionGeneration, phase: phase,
                                                    deltaX: dx, deltaY: dy, isMomentum: isMomentum)
                            let returning = phase == .ended || phase == .cancelled
                            if returning && !reduceMotion && fired == nil {
                                withAnimation(.spring(response: DesignTokens.motionQuick, dampingFraction: 1)) { swipe = next }
                            } else if next != swipe {
                                swipe = next
                            }
                            if let fired { _ = controller.triggerSwipe(fired) }
                        }
                        .allowsHitTesting(false)
                    )
            }

            HStack(spacing: 14) {
                Text("← \(card.otherChoices.first?.label ?? "Other")")
                    .font(.system(size: 11.5))
                    .foregroundStyle(muted)
                if let up = card.upChoice {
                    Text("↑ \(up.label)")
                        .font(.system(size: 11.5))
                        .foregroundStyle(muted)
                }
                Text("→ \(presentation.rightVerdict.allowed ? primaryLabel(card) : "Open card")")
                    .font(.system(size: 11.5))
                    .foregroundStyle(muted)
                Text("⌘Z Undo (\(Int(ceil(controller.undoWindowSeconds)))s)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(muted)
            }

            Spacer(minLength: 8)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func slidingBookmark(card: DecideCard, direction: DecideSwipeDirection, allowed: Bool, committed: Bool) -> some View {
        let label: String = {
            if !allowed { return "Open card" }
            switch direction {
            case .right: return primaryLabel(card)
            case .left: return card.otherChoices.first?.label ?? "Send back"
            case .up: return card.upChoice?.label ?? "Turn into task"
            }
        }()
        return HStack {
            if direction == .left { Spacer() }
            Text(label)
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(committed ? RoadmapColors.inverseInk : RoadmapColors.ink)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(committed ? RoadmapColors.ink : colors.surfaceRaised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            if direction == .right { Spacer() }
        }
        .padding(.horizontal, 16)
    }

    private func cardSurface(_ card: DecideCard, presentation: DecideCardPresentation) -> some View {
        let rightVerdict = presentation.rightVerdict

        return VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                let tone: TaskStatusTone = card.chipTone == "ask" ? .needs : TaskStatusTone(fromWire: card.chipTone)
                WorkStatusSymbol(tone.workTone)
                Text(card.chip).font(.body.weight(.medium))

                if let project = card.project {
                    Text(project)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(muted)
                }

                Spacer()

                Text(card.age)
                    .font(.system(size: 11))
                    .foregroundStyle(muted)
            }

            Text(verbatim: card.title)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(RoadmapColors.ink)
                .fixedSize(horizontal: false, vertical: true)

            if let summary = card.summary, !summary.isEmpty {
                Text(verbatim: summary)
                    .font(.system(size: 13))
                    .foregroundStyle(RoadmapColors.ink.opacity(0.88))
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let quote = card.agentQuote {
                let byLine = (quote.count ?? 1) > 1
                    ? "\(quote.attribution) (\(quote.count ?? 1) reports)"
                    : quote.attribution
                HStack(alignment: .top, spacing: 8) {
                    Rectangle()
                        .fill(RoadmapColors.line)
                        .frame(width: 2)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: byLine)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(muted)
                        Text(verbatim: quote.text)
                            .font(.system(size: 12.5))
                            .foregroundStyle(RoadmapColors.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            if !presentation.visibleFacts.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(presentation.visibleFacts.prefix(4), id: \.self) { fact in
                        Text(fact)
                            .font(.callout)
                            .foregroundStyle(muted)
                    }
                }
            }

            if card.kind == "result", let client = proofClient, let task = card.taskId, let run = card.mainChoice?.runId {
                ResultProofLine(client: client, task: task, run: run)
            }

            if !presentation.visibleCaveats.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(presentation.visibleCaveats, id: \.self) { caveat in
                        Text(caveat)
                            .font(.body.weight(.medium))
                            .foregroundStyle(RoadmapColors.ink)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            Divider().overlay(RoadmapColors.line)

            if card.kind == "question" {
                DeckAnswers(card: card, open: {
                    onOpenCard?(card)
                }) { choice in
                    guard controller.currentCard == card else { return }
                    controller.chooseOtherOption(choice)
                }
            } else {
                HStack(spacing: 10) {
                    if rightVerdict.allowed, reviewLabel(card) == nil {
                        Button("Open card") {
                            onOpenCard?(card)
                        }
                        .buttonStyle(RoadmapButtonStyle(.ghost, compact: false))
                    }

                    if card.otherChoices.count == 1, let other = card.otherChoices.first {
                        Button(other.label) {
                            _ = controller.triggerSwipe(.left)
                        }
                        .buttonStyle(RoadmapButtonStyle(.outline, compact: false))
                    } else if card.otherChoices.count > 1 {
                        Menu("More choices") {
                            ForEach(card.otherChoices, id: \.id) { choice in
                                Button(choice.label) {
                                    controller.chooseOtherOption(choice)
                                }
                            }
                        }
                        .menuStyle(.borderlessButton)
                    }

                    if let up = card.upChoice {
                        Button(up.label) {
                            _ = controller.triggerSwipe(.up)
                        }
                        .buttonStyle(RoadmapButtonStyle(.outline, compact: false))
                    }

                    Spacer()

                    if rightVerdict.allowed, card.mainChoice != nil {
                        Button(primaryLabel(card)) {
                            _ = controller.triggerSwipe(.right)
                        }
                        .buttonStyle(RoadmapButtonStyle(.primary, compact: false))
                    } else {
                        Button("Open card") {
                            onOpenCard?(card)
                        }
                        .buttonStyle(RoadmapButtonStyle(.outline, compact: false))
                    }
                }
            }
        }
        .padding(20)
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
    }

    private func notePromptSheet(_ prompt: DecideNotePrompt) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(prompt.choice.label)
                .font(DesignTokens.typeTitle2)
                .foregroundStyle(RoadmapColors.ink)
                .accessibilityAddTraits(.isHeader)
            Text("Tell the agent what should change on \(prompt.card.title).")
                .font(DesignTokens.typeCallout)
                .foregroundStyle(muted)
            TextEditor(text: $noteDraft)
                .accessibilityLabel("Feedback note")
                .focused($noteFocused)
                .scrollContentBackground(themed ? .hidden : .automatic)
                .font(DesignTokens.typeCallout)
                .frame(height: 92)
                .padding(6)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            let feedback = FeedbackNote(noteDraft)
            FeedbackCount(feedback)
            if let reason = controller.reasonBanner {
                Text(reason).font(DesignTokens.typeFootnote)
            }
            HStack {
                Spacer()
                Button("Cancel") {
                    noteDraft = ""
                    controller.cancelNote()
                }
                .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
                .keyboardShortcut(.cancelAction)
                Button("Send back") {
                    controller.submitNotePrompt(note: noteDraft)
                    if controller.notePrompt == nil { noteDraft = "" }
                }
                .buttonStyle(RoadmapButtonStyle(.primary, compact: false))
                .disabled(!feedback.canSend)
                .keyboardShortcut(.return, modifiers: [.command])
            }
        }
        .padding(18)
        .frame(width: 420)
        .onAppear {
            noteDraft = controller.draft(for: prompt)
            noteFocused = true
        }
    }

    private var emptyDeckView: some View {
        Group {
            if controller.isLoading || controller.isLoadingMore || (controller.deck == nil && controller.loadError == nil) {
                ProgressView("Loading decisions…")
            } else if let error = controller.loadError {
                ContentUnavailableView {
                    Label("Couldn’t load decisions", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(error)
                } actions: {
                    Button("Retry") { Task { await controller.reload() } }
                }
            } else if !controller.pendingCommits.isEmpty || !controller.sendingLabels.isEmpty {
                ProgressView("Finishing decisions…")
            } else if controller.hasMoreCursor {
                Button("Load more decisions") { Task { await controller.loadMore() } }
            } else {
                ContentUnavailableView("Nothing waiting on you", systemImage: "checkmark.circle")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

struct TrackpadSwipeCaptureView: NSViewRepresentable {
    let onScroll: @MainActor (TrackpadSwipeAccumulator.Phase, Double, Double, Bool) -> Void

    func makeNSView(context: Context) -> NSView {
        let view = NSView(frame: .zero)
        context.coordinator.install(in: view)
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        context.coordinator.onScroll = onScroll
    }

    static func dismantleNSView(_ nsView: NSView, coordinator: Coordinator) {
        coordinator.teardown()
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onScroll: onScroll)
    }

    @MainActor
    final class Coordinator {
        var onScroll: @MainActor (TrackpadSwipeAccumulator.Phase, Double, Double, Bool) -> Void
        private var monitor: Any?
        private var tracking = false
        private weak var hostView: NSView?

        init(onScroll: @escaping @MainActor (TrackpadSwipeAccumulator.Phase, Double, Double, Bool) -> Void) {
            self.onScroll = onScroll
        }

        func install(in view: NSView) {
            hostView = view
            teardown()
            monitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { [weak self] event in
                guard let self else { return event }
                guard event.hasPreciseScrollingDeltas else { return event }
                let phase: TrackpadSwipeAccumulator.Phase?
                switch event.phase {
                case .began: phase = .began
                case .changed: phase = .changed
                case .ended: phase = .ended
                case .cancelled: phase = .cancelled
                default: phase = nil
                }
                guard let phase else { return event }
                let windowNumber = event.windowNumber
                let dx = Double(event.scrollingDeltaX)
                let dy = Double(event.scrollingDeltaY)
                let isMomentum = !event.momentumPhase.isEmpty
                MainActor.assumeIsolated {
                    guard let view = self.hostView, let hostWindow = view.window, hostWindow.windowNumber == windowNumber,
                          hostWindow.attachedSheet == nil, !view.isHiddenOrHasHiddenAncestor else { return }
                    if phase == .began {
                        self.tracking = view.visibleRect.contains(view.convert(event.locationInWindow, from: nil))
                    }
                    guard self.tracking else { return }
                    if phase == .ended || phase == .cancelled { self.tracking = false }
                    self.onScroll(phase, dx, dy, isMomentum)
                }
                return event
            }
        }

        func teardown() {
            if let monitor {
                NSEvent.removeMonitor(monitor)
                self.monitor = nil
            }
        }
    }
}

struct DecideDeckKeyMonitorView: NSViewRepresentable {
    let onLeft: @MainActor () -> Void
    let onRight: @MainActor () -> Void
    let onUp: @MainActor () -> Void
    let onPrev: @MainActor () -> Void
    let onNext: @MainActor () -> Void
    let onUndo: @MainActor () -> Bool

    func makeNSView(context: Context) -> NSView {
        let view = NSView(frame: .zero)
        context.coordinator.install(in: view)
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        context.coordinator.onLeft = onLeft
        context.coordinator.onRight = onRight
        context.coordinator.onUp = onUp
        context.coordinator.onPrev = onPrev
        context.coordinator.onNext = onNext
        context.coordinator.onUndo = onUndo
    }

    static func dismantleNSView(_ nsView: NSView, coordinator: Coordinator) {
        coordinator.teardown()
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onLeft: onLeft, onRight: onRight, onUp: onUp, onPrev: onPrev, onNext: onNext, onUndo: onUndo)
    }

    @MainActor
    final class Coordinator {
        var onLeft: @MainActor () -> Void
        var onRight: @MainActor () -> Void
        var onUp: @MainActor () -> Void
        var onPrev: @MainActor () -> Void
        var onNext: @MainActor () -> Void
        var onUndo: @MainActor () -> Bool
        private var monitor: Any?
        private weak var hostView: NSView?

        init(
            onLeft: @escaping @MainActor () -> Void,
            onRight: @escaping @MainActor () -> Void,
            onUp: @escaping @MainActor () -> Void,
            onPrev: @escaping @MainActor () -> Void,
            onNext: @escaping @MainActor () -> Void,
            onUndo: @escaping @MainActor () -> Bool
        ) {
            self.onLeft = onLeft
            self.onRight = onRight
            self.onUp = onUp
            self.onPrev = onPrev
            self.onNext = onNext
            self.onUndo = onUndo
        }

        func install(in view: NSView) {
            hostView = view
            teardown()
            monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard let self else { return event }
                let handled = MainActor.assumeIsolated {
                    guard self.hostView?.isHiddenOrHasHiddenAncestor == false else { return false }
                    return Self.dispatch(
                        event: event,
                        hostWindow: self.hostView?.window,
                        onLeft: self.onLeft,
                        onRight: self.onRight,
                        onUp: self.onUp,
                        onPrev: self.onPrev,
                        onNext: self.onNext,
                        onUndo: self.onUndo
                    )
                }
                return handled ? nil : event
            }
        }

        func teardown() {
            if let monitor {
                NSEvent.removeMonitor(monitor)
                self.monitor = nil
            }
        }

        static func dispatch(
            event: NSEvent,
            hostWindow: NSWindow?,
            onLeft: @MainActor () -> Void,
            onRight: @MainActor () -> Void,
            onUp: @MainActor () -> Void,
            onPrev: @MainActor () -> Void,
            onNext: @MainActor () -> Void,
            onUndo: @MainActor () -> Bool
        ) -> Bool {
            guard let hostWindow, hostWindow.windowNumber == event.windowNumber, hostWindow.attachedSheet == nil else { return false }
            if hostWindow.firstResponder is NSTextView || hostWindow.firstResponder is NSTextField {
                return false
            }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            let command = flags.contains(.command)
            let option = flags.contains(.option)
            let control = flags.contains(.control)
            let chars = (command ? event.characters : event.charactersIgnoringModifiers) ?? ""
            if command && !option && !control && chars.lowercased() == "z" {
                return onUndo()
            }
            guard !command && !option && !control else { return false }
            switch event.keyCode {
            case 123: onLeft(); return true
            case 124: onRight(); return true
            case 126: onUp(); return true
            default: break
            }
            if chars == "[" { onPrev(); return true }
            if chars == "]" { onNext(); return true }
            return false
        }
    }
}
