#if os(iOS)
import SwiftUI
import ToolrollShared

/// Where a change is asked for, at the bottom of a saved workflow, with what became of it just above. It is there for
/// every workflow, also one whose steps stay on the Mac.
struct WorkflowAdjustBar: View {
    @Bindable var ask: WorkflowAdjusting
    let model: WorkflowIntentModel
    let offline: Bool
    @FocusState private var focused: Bool
    @State private var height: CGFloat = 0
    /// Where the words end, from the top of what shows of them.
    @State private var end: CGFloat = 0
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.accessibilityReduceMotion) private var still

    private var card: RoundedRectangle { RoundedRectangle(cornerRadius: DesignTokens.radiusComposerPhone, style: .continuous) }
    /// Saving what the card shows.
    private var applying: Bool { model.choosing?.control == .ask || ask.sending }
    private var problem: String? { ask.problem ?? (model.problem?.control == .ask ? model.problem?.said : nil) }

    /// What shows of the card's words. Less of them while the keyboard is up.
    private var tall: CGFloat { min(height, focused ? 140 : size.isAccessibilitySize ? 240 : 260) }

    private var more: Bool { end > tall + 8 }
    /// The room "More below" takes at the end of what shows.
    private var below: CGFloat { focused ? 36 : 64 }

    /// All of it, or the start of it with more to read plainly marked.
    private var words: some View {
        ScrollViewReader { place in
            ScrollView {
                content.frame(maxWidth: .infinity, alignment: .leading).id("words")
                    .onGeometryChange(for: CGSize.self) { CGSize(width: $0.size.height, height: $0.frame(in: .named("words")).maxY) } action: { (height, end) = ($0.width, $0.height) }
            }
            .coordinateSpace(.named("words"))
            .scrollBounceBehavior(.basedOnSize)
            .scrollIndicatorsFlash(onAppear: true)
            .frame(height: tall)
            // The words end before the button does, so nothing of them is behind it.
            .mask {
                VStack(spacing: 0) {
                    Color.black
                    LinearGradient(colors: [.black, .clear], startPoint: .top, endPoint: .bottom).frame(height: more ? below / 2 : 0)
                    Color.clear.frame(height: more ? below / 2 : 0)
                }
            }
            .overlay(alignment: .bottom) {
                if more {
                    Button { withAnimation(still ? nil : .smooth(duration: DesignTokens.motionPage)) { place.scrollTo("words", anchor: .bottom) } } label: {
                        Label("More below", systemImage: "chevron.down").font(DesignTokens.typeFootnote.weight(.semibold)).foregroundStyle(DesignTokens.textPrimary)
                            .frame(maxWidth: .infinity, minHeight: below, alignment: .bottom)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    // VoiceOver reads all of it as it is.
                    .accessibilityHidden(true)
                    .transition(.opacity)
                }
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if ask.phase != .writing {
                // Long words scroll above their buttons, which are always there. The page behind never moves.
                VStack(spacing: 12) {
                    words
                    if ask.phase != .thinking { buttons }
                }
                .padding(16)
                .background(colors.surfaceCell, in: card)
                .overlay { if scheme == .light { card.strokeBorder(.black.opacity(0.06)) } }
                .transition(still ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("workflow.adjust.card")
            }
            ask.listening()
            if let problem { note(problem, DesignTokens.statusFailed).accessibilityIdentifier("workflow.adjust.problem") }
            else if ask.left < 100 { note(ask.left < 0 ? "Remove \(-ask.left) characters" : "\(ask.left) characters left", ask.left < 0 ? DesignTokens.statusFailed : .secondary) }
            // Large text gives the words a line of their own, and all of what the box asks for shows.
            let line = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .trailing, spacing: 0)) : AnyLayout(HStackLayout(alignment: .bottom, spacing: 4))
            line {
                TextField(ask.placeholder, text: $ask.words, prompt: Text(verbatim: ""), axis: .vertical)
                    .textFieldStyle(.plain).font(DesignTokens.typeBody).lineLimit(1...5)
                    .focused($focused)
                    .accessibilityLabel(Text(verbatim: ask.placeholder))
                    .accessibilityIdentifier("workflow.adjust")
                    .padding(.vertical, 4)
                    .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading)
                    .background(alignment: .leading) {
                        if ask.words.isEmpty {
                            Text(verbatim: ask.placeholder).font(DesignTokens.typeBody).foregroundStyle(DesignTokens.textSecondary).lineLimit(1).minimumScaleFactor(0.6)
                                .allowsHitTesting(false).accessibilityHidden(true)
                        }
                    }
                    .padding(.horizontal, 12)
                HStack(spacing: 4) {
                    ask.microphone($ask.words).frame(minHeight: DesignTokens.targetTouch)
                    WorkflowGoButton(thinking: ask.phase == .thinking, ready: ask.canSend && !offline && !applying, focused: focused, id: "workflow.adjust", stop: ask.stop) {
                        focused = false
                        ask.send(model.source)
                    }
                }
            }
            .padding(6)
            .background(colors.composerFill(scheme), in: card)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .animation(still ? nil : .smooth(duration: DesignTokens.motionPage), value: ask.phase)
        .disabled(offline)
    }

    private func note(_ words: String, _ color: Color) -> some View {
        Text(verbatim: words).font(DesignTokens.typeFootnote).foregroundStyle(color).fixedSize(horizontal: false, vertical: true).padding(.horizontal, 12)
    }

    @ViewBuilder private var content: some View {
        VStack(alignment: .leading, spacing: 12) {
            switch ask.phase {
            case .writing: EmptyView()
            case .thinking:
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Working out the change…").font(DesignTokens.typeCallout).foregroundStyle(.secondary)
                }
                .accessibilityElement(children: .combine)
            case .asks(let question, _):
                heading(question)
            case .cant(let why):
                heading(why)
            case .proposal(let proposal):
                heading(proposal.needsMac ? "Review this on your Mac" : "Proposed change")
                ForEach(proposal.rows.indices, id: \.self) { index in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: proposal.rows[index].label).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                        Text(verbatim: proposal.rows[index].text).font(DesignTokens.typeBody).foregroundStyle(DesignTokens.textPrimary)
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityElement(children: .combine)
                }
                if let said = proposal.said { Text(verbatim: said).font(DesignTokens.typeFootnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
            case .sent(let said):
                Label { Text("Sent to your Mac").font(DesignTokens.typeHeadline) } icon: { Image(systemName: "desktopcomputer").foregroundStyle(.secondary) }
                    .accessibilityIdentifier("workflow.adjust.sent")
                Text(verbatim: said).font(DesignTokens.typeBody).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func heading(_ words: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            // The keyboard leaves room for one of them, and the change matters more.
            if !focused { Text(verbatim: "“" + ask.said + "”").font(DesignTokens.typeFootnote).foregroundStyle(.secondary).lineLimit(3) }
            Text(verbatim: words).font(DesignTokens.typeHeadline).foregroundStyle(DesignTokens.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("workflow.adjust.heading")
        }
    }

    private func wide(_ words: String) -> some View { Text(verbatim: words).frame(maxWidth: .infinity) }

    @ViewBuilder private var buttons: some View {
        switch ask.phase {
        case .writing, .thinking: EmptyView()
        case .asks(_, let options):
            VStack(spacing: 8) {
                ForEach(options, id: \.self) { option in secondary(option) { ask.send(model.source, answer: option) } }
                secondary("Cancel") { ask.dismiss() }
            }
        case .cant: secondary("OK") { ask.dismiss() }
        case .proposal(let proposal): decide(proposal)
        case .sent: secondary("Done") { ask.dismiss() }.accessibilityIdentifier("workflow.adjust.done")
        }
    }

    private func secondary(_ words: String, _ press: @escaping () -> Void) -> some View {
        Button(action: press) { wide(words) }.buttonStyle(ThemeButtonStyle(.secondary, compact: false))
    }

    private func decide(_ proposal: WorkflowAdjusted.Proposal) -> some View {
        let stacked = size.isAccessibilitySize
        let layout = stacked ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        let cancel = secondary("Cancel") { ask.dismiss() }.accessibilityIdentifier("workflow.adjust.cancel")
        return layout {
            if !stacked { cancel }
            Button { focused = false; if proposal.needsMac { ask.sendToMac() } else { model.apply(proposal) } } label: {
                Group {
                    if applying { ProgressView().controlSize(.small) } else { Text(proposal.needsMac ? "Send to Mac" : "Apply") }
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(ThemeButtonStyle(compact: false))
            .accessibilityLabel(proposal.needsMac ? "Send to Mac" : "Apply")
            .accessibilityIdentifier("workflow.adjust.apply")
            if stacked { cancel }
        }
        .disabled(applying || model.busy)
    }
}
#endif
