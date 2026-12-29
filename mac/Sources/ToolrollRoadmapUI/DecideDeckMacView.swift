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

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var noteDraft: String = ""

    private let proofClient: ToolrollClient?

    public init(controller: DecideDeckController, proofClient: ToolrollClient? = nil, onOpenCard: ((DecideCard) -> Void)? = nil) {
        self.controller = controller
        self.proofClient = proofClient
        self.onOpenCard = onOpenCard
    }

    private var activePresentation: DecideCardPresentation? {
        guard let card = controller.currentCard else { return nil }
        return DecideCardPresentation.resolve(
            card: card,
            activeBanner: controller.reasonBanner,
            dragDirection: controller.swipeAccumulator.candidateDirection
        )
    }

    public var body: some View {
        let presentation = activePresentation
        let bannerText = presentation?.topBanner ?? controller.reasonBanner
        let bannerDismissible = presentation?.bannerDismissible ?? (controller.reasonBanner != nil)

        VStack(spacing: 0) {
            headerBar
            Divider().overlay(RoadmapColors.line)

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
                deckStage(card, presentation: presentation)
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
        .onAppear {
            if controller.deck == nil {
                Task { await controller.reload() }
            }
        }
        .sheet(item: $controller.notePrompt) { prompt in
            notePromptSheet(prompt)
                .onAppear { noteDraft = controller.draft(for: prompt) }
                .background { if themed { colors.surfaceWindow } }
        }
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            Text("Swipe to decide")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(RoadmapColors.ink)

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
                .help("Previous card ([)")

                Button { controller.stepNext() } label: {
                    Image(systemName: "chevron.right")
                }
                .buttonStyle(RoadmapButtonStyle(.outline, compact: true))
                .disabled(controller.cards.count < 2 && !controller.hasMoreCursor)
                .help("Next card (])")
            }

            Button {
                Task { await controller.reload() }
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(RoadmapButtonStyle(.ghost, compact: true))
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
        let offset = reduceMotion ? 0 : controller.swipeAccumulator.clampedOffset
        let progress = controller.swipeAccumulator.progress
        let dir = controller.swipeAccumulator.candidateDirection
        let verdict = dir.map { DecideDeckPolicy.evaluate(card: card, direction: $0) }
        let committed = progress >= 1.0 && (verdict?.allowed ?? false)

        return VStack(spacing: 16) {
            Spacer(minLength: 8)

            ZStack {
                if let dir {
                    slidingBookmark(card: card, direction: dir, allowed: verdict?.allowed ?? false, committed: committed)
                        .frame(maxWidth: 560)
                }

                cardSurface(card, presentation: presentation)
                    .frame(maxWidth: 560)
                    .offset(x: offset * ((verdict?.allowed ?? true) ? 1.0 : 0.25))
                    .overlay(
                        TrackpadSwipeCaptureView { phase, dx, dy, isMomentum in
                            if let fired = controller.swipeAccumulator.record(phase: phase, deltaX: dx, deltaY: dy, isMomentum: isMomentum) {
                                _ = controller.triggerSwipe(fired)
                            }
                        }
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
                Text("⌘Z Undo (4s)")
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
                .background(committed ? RoadmapColors.ink : colors.surfaceCell, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(RoadmapColors.ink, lineWidth: 1.2))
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
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(card.chipTone == "needs" ? RoadmapColors.ink : RoadmapColors.line, lineWidth: 1)
        )
        .shadow(color: Color.black.opacity(0.08), radius: 12, y: 3)
    }

    private func notePromptSheet(_ prompt: DecideNotePrompt) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(prompt.choice.label)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(RoadmapColors.ink)
            Text("Tell the agent what should change on \(prompt.card.title).")
                .font(.system(size: 12))
                .foregroundStyle(muted)
            TextEditor(text: $noteDraft)
                .scrollContentBackground(themed ? .hidden : .automatic)
                .font(.system(size: 12.5))
                .frame(height: 92)
                .padding(6)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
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
    }

    private var emptyDeckView: some View {
        VStack(spacing: 8) {
            if controller.isLoadingMore {
                Text("Loading more decisions…")
                    .font(.system(size: 13))
                    .foregroundStyle(muted)
            } else {
                Text("Nothing waiting on you")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(RoadmapColors.ink)
                Text(!controller.pendingCommits.isEmpty || !controller.sendingLabels.isEmpty
                     ? "Waiting to finish your recent swipes."
                     : "You're caught up across approvals, results, and Roadmap Inbox.")
                    .font(.system(size: 12.5))
                    .foregroundStyle(muted)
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
                    guard let hostWindow = self.hostView?.window, hostWindow.windowNumber == windowNumber else { return }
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
                    Self.dispatch(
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
            guard let hostWindow, hostWindow.windowNumber == event.windowNumber else { return false }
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
