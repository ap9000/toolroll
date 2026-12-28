import SwiftUI
import ToolrollShared

/// What the chain shows where the next step goes.
struct WorkflowSaySlot {
    let spot: WorkflowEdit.Spot
    let view: (_ joins: Bool) -> AnyView
    static let id = "workflow.say.slot"
}

/// Where a step is said. The same box on both apps, under the chain.
struct WorkflowSayBox<Library: View>: View {
    @Bindable var say: WorkflowSay
    let enabled: Bool
    @Binding var picking: Bool
    let send: () -> Void
    @ViewBuilder let library: () -> Library
    @FocusState private var focused: Bool
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.colorScheme) private var scheme
    @Environment(\.self) private var environment
    @ScaledMetric(relativeTo: .body) private var circle: CGFloat = 32

    #if os(macOS)
    private static var radius: CGFloat { DesignTokens.radiusComposer }
    private static var touch: CGFloat { 32 }
    #else
    private static var radius: CGFloat { DesignTokens.radiusComposerPhone }
    private static var touch: CGFloat { DesignTokens.targetTouch }
    #endif

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            say.listening()
            if let problem = say.problem { note(problem, .red).accessibilityIdentifier("workflow.say.problem") }
            else if say.left < 100 {
                note(say.left < 0 ? "Remove \(counted(-say.left))" : "\(counted(say.left)) left", say.left < 0 ? .red : .secondary)
            }
            HStack(alignment: .bottom, spacing: 4) {
                Button { picking = true } label: {
                    Image(systemName: "plus").font(DesignTokens.typeBody.weight(.medium)).foregroundStyle(DesignTokens.textSecondary)
                        .frame(width: Self.touch, height: Self.touch).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Pick a block")
                .accessibilityIdentifier("workflow.say.pick")
                .workflowLibrary(isPresented: $picking, content: library)
                TextField(say.placeholder, text: $say.words, prompt: prompt, axis: .vertical)
                    .textFieldStyle(.plain).font(DesignTokens.typeBody).lineLimit(1...6)
                    .focused($focused)
                    .frame(minHeight: Self.touch)
                    .accessibilityLabel(Text(verbatim: say.placeholder))
                    .accessibilityIdentifier("workflow.say")
                    #if os(macOS)
                    .overlay(alignment: .leading) {
                        if say.words.isEmpty {
                            Text(verbatim: say.placeholder).font(DesignTokens.typeBody).foregroundStyle(DesignTokens.textSecondary).lineLimit(1)
                                .allowsHitTesting(false).accessibilityHidden(true)
                        }
                    }
                    .onSubmit(send)
                    #endif
                say.microphone($say.words).frame(minHeight: Self.touch)
                go
            }
            .padding(6)
            .background(colors.composerFill(scheme), in: RoundedRectangle(cornerRadius: Self.radius, style: .continuous))
        }
        .disabled(!enabled)
        .onChange(of: focused) { _, now in say.focused = now }
        .onChange(of: say.wanted) { focused = true }
    }

    /// A plain field on the Mac draws its prompt as dark as typed words, so there the box draws its own.
    private var prompt: Text? {
        #if os(macOS)
        Text(verbatim: "")
        #else
        nil
        #endif
    }

    private var go: some View {
        WorkflowGoButton(thinking: say.phase == .thinking, ready: say.canSend && enabled, focused: focused, id: "workflow.say", stop: say.stop) { focused = false; send() }
    }

    private func counted(_ characters: Int) -> String { characters == 1 ? "1 character" : "\(characters) characters" }

    private func note(_ words: String, _ color: Color) -> some View {
        Text(verbatim: words).font(DesignTokens.typeFootnote).foregroundStyle(color)
            .fixedSize(horizontal: false, vertical: true).padding(.horizontal, 12)
    }
}

/// Sends the words, or stops while they are worked out.
struct WorkflowGoButton: View {
    let thinking, ready, focused: Bool
    let id: String
    let stop, send: () -> Void
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.self) private var environment
    @ScaledMetric(relativeTo: .body) private var circle: CGFloat = 32

    #if os(macOS)
    private static var touch: CGFloat { 32 }
    #else
    private static var touch: CGFloat { DesignTokens.targetTouch }
    #endif

    var body: some View {
        let pair = colors.buttons.pair(.primary, accent: environment.toolrollButtonAccent, cell: colors.surfaceCell, in: environment)
        Button { if thinking { stop() } else { send() } } label: {
            Image(systemName: thinking ? "stop.fill" : "arrow.up")
                .font(.system(size: min(circle, 44) * 0.45, weight: .bold))
                .foregroundStyle(pair.text)
                .frame(width: min(circle, 44), height: min(circle, 44))
                .background(Circle().fill(pair.fill.opacity(thinking || ready ? 1 : 0.4)))
                .frame(minWidth: Self.touch, minHeight: Self.touch)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!thinking && !ready)
        #if os(iOS)
        .keyboardShortcut(focused ? KeyboardShortcut(.return, modifiers: .command) : nil)
        #endif
        .accessibilityLabel(thinking ? "Stop" : "Send")
        .accessibilityIdentifier(id + (thinking ? ".stop" : ".send"))
    }
}

/// The place for the next step, and in it what became of the words.
struct WorkflowSayCard: View {
    struct Actions {
        let keep, pick: () -> Void
        /// Adds a block of this kind with the words as they are.
        let offer: (WorkflowEdit.Kind) -> Void
        let answer: (String) -> Void
    }
    let say: WorkflowSay
    let source: WorkflowEdit
    let joins, enabled: Bool
    let actions: Actions
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var size

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: WorkflowMetrics.radius, style: .continuous) }
    private var top: CGFloat { WorkflowMetrics.pad + (joins ? WorkflowTab.height(size) : 0) }

    var body: some View {
        if say.phase == .writing {
            Text("Next step goes here").font(DesignTokens.typeBody.weight(.medium)).foregroundStyle(colors.tint)
                .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
                .padding(WorkflowMetrics.pad).padding(.top, top - WorkflowMetrics.pad)
                .background(colors.tint.opacity(0.16), in: shape)
                .accessibilityIdentifier("workflow.say.place")
        } else {
            VStack(alignment: .leading, spacing: 12) { content }
                .padding(WorkflowMetrics.pad).padding(.top, top - WorkflowMetrics.pad)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.workflowBlock(scheme), in: shape)
                .disabled(!enabled)
        }
    }

    @ViewBuilder private var content: some View {
        switch say.phase {
        case .writing: EmptyView()
        case .thinking:
            heading(say.said)
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Thinking…").font(DesignTokens.typeCallout).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("workflow.say.thinking")
        case .made(let made):
            ForEach(made.blocks.indices, id: \.self) { result(made.blocks[$0], first: $0 == 0) }
            Text(verbatim: made.example + ". Nothing was sent.").font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("workflow.say.example")
            buttons
        case .asks(let question, let options):
            heading(question, above: say.said)
            ForEach(options, id: \.self) { option in
                Button { actions.answer(option) } label: { wide(option) }.buttonStyle(ThemeButtonStyle(.secondary, compact: false))
            }
            .accessibilityIdentifier("workflow.say.option")
        case .cant(let why, let offers):
            heading(why, above: say.said)
            ForEach(source.kinds.filter { offers.contains($0.kind) }, id: \.kind) { kind in
                Button { actions.offer(kind) } label: { wide(kind.name) }.buttonStyle(ThemeButtonStyle(.secondary, compact: false))
                    .accessibilityIdentifier("workflow.say.offer." + kind.kind)
            }
            Button(action: actions.pick) { wide("Pick a block") }.buttonStyle(ThemeButtonStyle(.secondary, compact: false))
                .accessibilityIdentifier("workflow.say.pickInstead")
        }
    }

    private func wide(_ words: String) -> some View { Text(verbatim: words).frame(maxWidth: .infinity) }

    private var buttons: some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            Button { say.focus() } label: { wide("Change something") }.buttonStyle(ThemeButtonStyle(.secondary, compact: false))
                .accessibilityIdentifier("workflow.say.change")
            Button(action: actions.keep) { wide("Keep") }.buttonStyle(ThemeButtonStyle(compact: false))
                .accessibilityIdentifier("workflow.say.keep")
        }
    }

    private var away: some View {
        Button { say.dismiss() } label: {
            Image(systemName: "xmark").font(DesignTokens.typeFootnote.weight(.semibold)).foregroundStyle(.secondary)
                #if os(iOS)
                .frame(width: 44, height: 44)
                #else
                .frame(width: 24, height: 24)
                #endif
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Don’t add")
        .accessibilityIdentifier("workflow.say.dismiss")
        #if os(iOS)
        .padding(-10)
        #endif
    }

    private func heading(_ words: String, above: String? = nil) -> some View {
        row(WorkflowTile(symbol: "sparkles", color: "get", side: WorkflowMetrics.tile), closes: say.phase != .thinking) {
            if let above { Text(verbatim: "“" + above + "”").font(DesignTokens.typeFootnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
            Text(verbatim: words).font(DesignTokens.typeBody.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("workflow.say.heading")
        }
    }

    private func row<Words: View>(_ tile: WorkflowTile, closes: Bool, @ViewBuilder _ words: () -> Words) -> some View {
        HStack(alignment: .top, spacing: 12) {
            tile
            VStack(alignment: .leading, spacing: 4, content: words).frame(maxWidth: .infinity, minHeight: WorkflowMetrics.tile, alignment: .leading)
            if closes { away }
        }
    }

    @ViewBuilder private func result(_ block: WorkflowSay.Made.Block, first: Bool) -> some View {
        let kind = source.kind(of: block.stage)
        row(WorkflowTile(kind, side: WorkflowMetrics.tile), closes: first) {
            WorkflowSentenceView(parts: block.sentence.parts, step: block.stage.id, words: nil).font(DesignTokens.typeBody).fontWeight(.medium)
                .accessibilityElement().accessibilityLabel(Text(verbatim: block.sentence.text)).accessibilityIdentifier("workflow.say.block")
            if let how = source.how(block.stage) { WorkflowHow(how: how, after: how == "ai" ? "Uses AI each time" : "Fixed. No AI from now on.") }
        }
        if !block.shown.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(block.shown.indices, id: \.self) { setting(block.shown[$0]) }
                if !block.saved.isEmpty { saved(block.saved) }
            }
                .padding(WorkflowMetrics.pad)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.workflowCanvas(scheme), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }

    /// The block itself, where the example only shows what it comes to this time.
    private func saved(_ settings: [WorkflowSay.Made.Block.Saved]) -> some View {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(settings.indices, id: \.self) { index in
                    VStack(alignment: .leading, spacing: 2) {
                        label(settings[index].label)
                        Text(kept(settings[index].pieces)).font(DesignTokens.typeBody).fixedSize(horizontal: false, vertical: true)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            #if os(iOS)
            .padding(.bottom, 8)
            #else
            .padding(.top, 6)
            #endif
        } label: {
            Text("How it is saved").font(DesignTokens.typeFootnote)
                #if os(iOS)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                #endif
                .accessibilityIdentifier("workflow.say.saved")
        }
        .foregroundStyle(DesignTokens.textPrimary)
        #if os(iOS)
        .padding(.vertical, -8)
        #endif
    }

    private func label(_ words: String) -> some View {
        Text(verbatim: words.prefix(1).uppercased() + words.dropFirst()).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
    }

    private func kept(_ pieces: [WorkflowTextPiece]) -> AttributedString {
        var whole = AttributedString()
        for piece in pieces {
            switch piece {
            case .text(let text): whole += AttributedString(text)
            case .fillIn(let fillIn):
                var words = AttributedString(fillIn.words)
                words.backgroundColor = colors.tint.opacity(0.16)
                whole += words
            }
        }
        return whole
    }

    private func setting(_ shown: WorkflowSaid.Shown) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            label(shown.label)
            Text(Self.marked(shown)).font(DesignTokens.typeBody).fixedSize(horizontal: false, vertical: true)
            if let note = shown.note {
                Label { Text(verbatim: note).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: "exclamationmark.triangle") }
                    .font(DesignTokens.typeFootnote).foregroundStyle(DesignTokens.textPrimary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    /// What Claude added is underlined, so it shows without color.
    static func marked(_ shown: WorkflowSaid.Shown) -> AttributedString {
        guard let parts = shown.parts else { return AttributedString(shown.text) }
        var whole = AttributedString()
        for part in parts {
            var one = AttributedString(part.text)
            if part.added == true {
                one.underlineStyle = .single
                one.inlinePresentationIntent = .stronglyEmphasized
            }
            whole += one
        }
        return whole
    }
}

/// Whether a block runs the same way each time, and whether it ever ran.
struct WorkflowHow: View {
    let how: String?
    let after: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 4) {
            Image(systemName: how == "ai" ? "sparkles" : how == "fixed" ? "checkmark.seal.fill" : "circle.dashed").imageScale(.small)
                .foregroundStyle(how == "ai" ? WorkflowTile.color("make") : DesignTokens.textSecondary)
            Text(verbatim: after)
        }
        .font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
    }
}
