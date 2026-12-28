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
    @ScaledMetric(relativeTo: .body) private var tallest: CGFloat = 300
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.accessibilityReduceMotion) private var still

    private var card: RoundedRectangle { RoundedRectangle(cornerRadius: DesignTokens.radiusComposerPhone, style: .continuous) }
    /// Saving what the card shows.
    private var applying: Bool { model.choosing?.control == .ask || ask.sending }
    private var problem: String? { ask.problem ?? (model.problem?.control == .ask ? model.problem?.said : nil) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if ask.phase != .writing {
                // Long words scroll inside the card. The page behind it never moves.
                ScrollView {
                    content.padding(16).frame(maxWidth: .infinity, alignment: .leading)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(height, min(tallest, 380)))
                .background(colors.surfaceCell, in: card)
                .overlay { if scheme == .light { card.strokeBorder(.black.opacity(0.06)) } }
                .transition(still ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                .accessibilityIdentifier("workflow.adjust.card")
            }
            ask.listening()
            if let problem { note(problem, DesignTokens.statusFailed).accessibilityIdentifier("workflow.adjust.problem") }
            else if ask.left < 100 { note(ask.left < 0 ? "Remove \(-ask.left) characters" : "\(ask.left) characters left", ask.left < 0 ? DesignTokens.statusFailed : .secondary) }
            HStack(alignment: .bottom, spacing: 4) {
                TextField(ask.placeholder, text: $ask.words, axis: .vertical)
                    .textFieldStyle(.plain).font(DesignTokens.typeBody).lineLimit(1...5)
                    .focused($focused)
                    .padding(.leading, 12)
                    .frame(minHeight: DesignTokens.targetTouch)
                    .accessibilityLabel(Text(verbatim: ask.placeholder))
                    .accessibilityIdentifier("workflow.adjust")
                ask.microphone($ask.words).frame(minHeight: DesignTokens.targetTouch)
                WorkflowGoButton(thinking: ask.phase == .thinking, ready: ask.canSend && !offline && !applying, focused: focused, id: "workflow.adjust", stop: ask.stop) {
                    focused = false
                    ask.send(model.source)
                }
            }
            .padding(6)
            .background(colors.composerFill(scheme), in: card)
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .background(colors.surfaceWindow)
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
            case .asks(let question, let options):
                heading(question)
                ForEach(options, id: \.self) { option in
                    Button { ask.words = option; ask.send(model.source) } label: { wide(option) }.buttonStyle(ThemeButtonStyle(.secondary, compact: false))
                }
                Button { ask.dismiss() } label: { wide("Cancel") }.buttonStyle(ThemeButtonStyle(.secondary, compact: false))
            case .cant(let why):
                heading(why)
                Button { ask.dismiss() } label: { wide("OK") }.buttonStyle(ThemeButtonStyle(.secondary, compact: false))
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
                buttons(proposal)
            case .sent(let said):
                Label { Text("Sent to your Mac").font(DesignTokens.typeHeadline) } icon: { Image(systemName: "desktopcomputer").foregroundStyle(.secondary) }
                    .accessibilityIdentifier("workflow.adjust.sent")
                Text(verbatim: said).font(DesignTokens.typeBody).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Button { ask.dismiss() } label: { wide("Done") }.buttonStyle(ThemeButtonStyle(.secondary, compact: false))
            }
        }
    }

    private func heading(_ words: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: "“" + ask.said + "”").font(DesignTokens.typeFootnote).foregroundStyle(.secondary).lineLimit(3)
            Text(verbatim: words).font(DesignTokens.typeHeadline).foregroundStyle(DesignTokens.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("workflow.adjust.heading")
        }
    }

    private func wide(_ words: String) -> some View { Text(verbatim: words).frame(maxWidth: .infinity) }

    private func buttons(_ proposal: WorkflowAdjusted.Proposal) -> some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            Button { ask.dismiss() } label: { wide("Cancel") }.buttonStyle(ThemeButtonStyle(.secondary, compact: false))
                .accessibilityIdentifier("workflow.adjust.cancel")
            Button { if proposal.needsMac { ask.sendToMac() } else { model.apply(proposal) } } label: {
                Group {
                    if applying { ProgressView().controlSize(.small) }
                    else { Text(proposal.needsMac ? "Send to Mac" : "Apply") }
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(ThemeButtonStyle(compact: false))
            .accessibilityLabel(proposal.needsMac ? "Send to Mac" : "Apply")
            .accessibilityIdentifier("workflow.adjust.apply")
        }
        .disabled(applying || model.busy)
        .padding(.top, 4)
    }
}
#endif
