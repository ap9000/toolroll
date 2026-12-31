import SwiftUI
import ToolrollShared

/// One line of an "Up first" group. The engine decides the groups, their order and every word (src/for-you.ts); this
/// only draws them, as rows of a phone's list or inside a card.
public struct ForYouItemView: View {
    private let item: ForYouItem
    private let group: ForYouGroup
    private let lead: Bool
    private let act: () -> Void
    private let open: (EngineLink) -> Void
    @Binding private var folds: ForYouFolds
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// `lead`: whether this group's act is the screen's main one. `act` opens the task to do it: nothing is ever
    /// approved from here.
    public init(_ item: ForYouItem, of group: ForYouGroup, lead: Bool, folds: Binding<ForYouFolds>,
                act: @escaping () -> Void, open: @escaping (EngineLink) -> Void) {
        self.item = item
        self.group = group
        self.lead = lead
        self._folds = folds
        self.act = act
        self.open = open
    }

    public var body: some View {
        switch item {
        case .head: head
        case .fold(let words, let isOpen):
            Button { change { folds.toggle(group) } } label: {
                line {
                    Text(verbatim: words).foregroundStyle(DesignTokens.textSecondary)
                } trailing: {
                    Image(systemName: "chevron.right").rotationEffect(.degrees(isOpen ? 90 : 0))
                }
            }
            .buttonStyle(ForYouRowStyle())
            .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
            .accessibilityIdentifier("for-you-fold-\(group.id)")
        case .row(let row):
            Button { EngineLink(row.href).map(open) } label: {
                line {
                    Text(verbatim: row.title).font(DesignTokens.typeHeadline).foregroundStyle(DesignTokens.textPrimary)
                    Text(verbatim: row.line).font(.subheadline).foregroundStyle(DesignTokens.textSecondary)
                } trailing: { Image(systemName: "chevron.right") }
            }
            .buttonStyle(ForYouRowStyle())
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("for-you-row-\(row.id)")
        case .seeAll(let words):
            Button { change { folds.showAll(group) } } label: {
                line { Text(verbatim: words).foregroundStyle(.tint) } trailing: { EmptyView() }
            }
            .buttonStyle(ForYouRowStyle())
            .accessibilityIdentifier("for-you-all-\(group.id)")
        case .more(let more):
            Button { EngineLink(more.href).map(open) } label: {
                line {
                    Text(verbatim: more.label).foregroundStyle(DesignTokens.textSecondary)
                } trailing: { Image(systemName: "chevron.right") }
            }
            .buttonStyle(ForYouRowStyle())
        }
    }

    private func change(_ body: () -> Void) {
        withAnimation(reduceMotion ? nil : .easeOut(duration: DesignTokens.motionQuick), body)
    }

    private func line<Words: View, Mark: View>(@ViewBuilder _ words: () -> Words, @ViewBuilder trailing: () -> Mark) -> some View {
        HStack(spacing: DesignTokens.spaceMd) {
            VStack(alignment: .leading, spacing: 2, content: words)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            trailing().font(.footnote.weight(.semibold)).foregroundStyle(DesignTokens.textTertiary).accessibilityHidden(true)
        }
        #if os(iOS)
        .frame(minHeight: 44)
        #else
        .padding(.vertical, 8)
        #endif
        .contentShape(Rectangle())
    }

    private var head: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            if let before = group.before {
                let link = EngineLink(before.href)
                Button { link.map(open) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: 6) {
                        if before.working { glyph(.live) }
                        Text(verbatim: before.line)
                    }
                    .font(.subheadline)
                    .foregroundStyle(DesignTokens.textSecondary)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .allowsHitTesting(link != nil)
                .padding(.bottom, DesignTokens.spaceXs)
            }
            if let project = group.project {
                Text(verbatim: project).font(.footnote).foregroundStyle(DesignTokens.textSecondary)
            }
            Button { EngineLink(group.href).map(open) } label: {
                HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceSm) {
                    switch group.kind {
                    case .failed: glyph(.failed)
                    case .review: glyph(.needs)
                    default: EmptyView()
                    }
                    Text(verbatim: group.title).font(DesignTokens.typeHeadline)
                        .foregroundStyle(group.seen == true ? DesignTokens.textSecondaryOpaque : DesignTokens.textPrimary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if let sentence = group.sentence {
                Text(verbatim: sentence).font(.subheadline).foregroundStyle(DesignTokens.textSecondary)
            }
            Button(group.action.label, action: act)
                .buttonStyle(ThemeButtonStyle(lead ? .primary : .secondary, compact: !lead))
                .padding(.top, DesignTokens.spaceSm)
        }
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        // One item to VoiceOver: what it is, then its act. The rest are its named actions.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken)
        .accessibilityValue(group.seen == false ? "Unread" : "")
        .accessibilityHint(group.action.label)
        .accessibilityInputLabels([group.action.label, group.title])
        .accessibilityAddTraits(.isButton)
        .accessibilityAction { act() }
        .accessibilityActions {
            Button(group.action.label, action: act)
            if let before = group.before, let link = EngineLink(before.href) { Button(before.line) { open(link) } }
        }
        .accessibilityIdentifier("for-you-\(group.id)")
    }

    private var spoken: String {
        [group.title, group.sentence ?? (group.kind == .failed ? "Failed" : nil), group.before?.line, group.project]
            .compactMap { $0 }.joined(separator: ", ")
    }

    private func glyph(_ tone: WorkTone) -> some View {
        StatusGlyph(tone, animate: tone == .live)
            .alignmentGuide(.firstTextBaseline) { $0[.bottom] - $0.height * 0.22 }
    }
}

private struct ForYouRowStyle: ButtonStyle {
    @State private var hovered = false
    @Environment(\.toolrollThemeColors) private var colors
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            #if os(macOS)
            .padding(.horizontal, DesignTokens.spaceLg)
            .background(configuration.isPressed || hovered ? colors.surfaceRaised.opacity(0.5) : .clear)
            .onHover { hovered = $0 }
            #else
            .opacity(configuration.isPressed ? 0.6 : 1)
            #endif
    }
}

/// A group as a card, where the screen isn't a list.
public struct ForYouCard: View {
    private let group: ForYouGroup
    private let lead: Bool
    @Binding private var folds: ForYouFolds
    private let act: () -> Void
    private let open: (EngineLink) -> Void
    @Environment(\.toolrollThemeColors) private var colors

    public init(_ group: ForYouGroup, lead: Bool, folds: Binding<ForYouFolds>, act: @escaping () -> Void, open: @escaping (EngineLink) -> Void) {
        self.group = group
        self.lead = lead
        self._folds = folds
        self.act = act
        self.open = open
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(folds.items(group)) { item in
                if item == .head {
                    ForYouItemView(item, of: group, lead: lead, folds: $folds, act: act, open: open).padding(DesignTokens.spaceLg)
                } else {
                    Divider().padding(.leading, DesignTokens.spaceLg)
                    ForYouItemView(item, of: group, lead: lead, folds: $folds, act: act, open: open)
                        #if os(iOS)
                        .padding(.horizontal, DesignTokens.spaceLg)
                        .padding(.vertical, DesignTokens.spaceXs)
                        #endif
                }
            }
        }
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(group.title)
    }
}

/// "Waits for Listing page", with the tasks it names as links.
public struct WaitsForText: View {
    private let words: [LinkedWords]
    private let open: (String) -> Void

    public init(_ words: [LinkedWords], open: @escaping (String) -> Void) {
        self.words = words
        self.open = open
    }

    private var tasks: [(name: String, id: String)] {
        words.compactMap { word in
            guard case .task(let id) = EngineLink(word.href) else { return nil }
            return (word.text, id)
        }
    }

    private var linked: AttributedString {
        words.reduce(into: AttributedString()) { text, word in
            var piece = AttributedString(word.text)
            if let href = word.href, case .task = EngineLink(href) { piece.link = URL(string: href) }
            text.append(piece)
        }
    }

    public var body: some View {
        Text(linked)
            // Its own links only: chat text around it may still discard every other one.
            .environment(\.openURL, OpenURLAction { url in
                guard case .task(let id) = EngineLink(url.relativeString) else { return .discarded }
                open(id)
                return .handled
            })
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(words.words)
            .accessibilityActions {
                ForEach(tasks, id: \.id) { task in Button("Open \(task.name)") { open(task.id) } }
            }
    }
}
