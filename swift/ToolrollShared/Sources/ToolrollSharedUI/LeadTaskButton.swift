import SwiftUI
import ToolrollShared

public extension EnvironmentValues {
    @Entry var newestLeadTasks: Set<Int>? = nil
}

public struct LeadNeedHeading: View {
    public init() {}

    public var body: some View {
        HStack(spacing: DesignTokens.spaceSm) {
            StatusGlyph(.needs)
            Text(Vocabulary.Status.needsYou.word)
                .font(DesignTokens.typeCallout.weight(.semibold))
                .foregroundStyle(DesignTokens.textPrimary)
        }
    }
}

private struct LeadTaskButton: View {
    let item: LeadTaskMention
    let prominent: Bool
    let inList: Bool
    let open: () -> Void
    @Environment(\.self) private var env

    var body: some View {
        Button(action: open) {
            Group {
                if prominent && inList {
                    HStack(spacing: DesignTokens.spaceSm) {
                        StatusGlyph(.needs)
                        details
                        Image(systemName: "chevron.right").foregroundStyle(.secondary)
                    }
                    .padding(.vertical, DesignTokens.spaceSm)
                } else if prominent {
                    VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                        LeadNeedHeading()
                        details
                        if item.showsAction { action.padding(.top, DesignTokens.spaceXs) }
                    }
                    .padding(DesignTokens.spaceMd)
                } else if inList {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: DesignTokens.spaceSm) {
                            Text(verbatim: item.title).fontWeight(.medium).fixedSize()
                            Spacer(minLength: 0)
                            outcome.fixedSize().frame(minWidth: outcomeWidth, alignment: .trailing)
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(DesignTokens.textSecondaryOpaque)
                                .accessibilityHidden(true)
                        }
                        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                            Text(verbatim: item.title).fontWeight(.medium).lineLimit(env.dynamicTypeSize.isAccessibilitySize ? nil : 3)
                            outcome
                        }
                    }
                    .font(DesignTokens.typeCallout)
                    .padding(.vertical, DesignTokens.spaceSm)
                } else {
                    Text(verbatim: "\(item.title) · \(item.headline)")
                        .font(DesignTokens.typeFootnote)
                        .foregroundStyle(.secondary)
                }
            }
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: prominent ? item.spokenLabel : "\(item.title), \(item.headline)"))
        .accessibilityHint(Text(verbatim: prominent ? item.action : "Open task"))
        .accessibilityInputLabels([Text(verbatim: prominent ? item.action : "Open task"), Text(verbatim: item.title)])
        .accessibilityIdentifier("lead.task.\(item.id)")
        .animation(env.accessibilityReduceMotion ? nil : .easeOut(duration: DesignTokens.motionFast), value: prominent)
    }

    @ScaledMetric(relativeTo: .footnote) private var outcomeWidth: CGFloat = 72

    private var outcomeColor: Color {
        switch item.headline {
        case "Failed": DesignTokens.textFailed
        case "Done": DesignTokens.textDone
        case "Needs you", "Ready", "Ready for review": DesignTokens.textNeeds
        case "Building", "Planning", "Running", "Working": DesignTokens.textWorking
        default: DesignTokens.textSecondaryOpaque
        }
    }

    private var outcome: some View {
        HStack(spacing: DesignTokens.spaceXs) {
            switch item.headline {
            case "Failed": StatusGlyph(.failed, animate: false, size: 13)
            case "Done": StatusGlyph(.done, animate: false, size: 13)
            case "Stopped": Image(systemName: "stop.circle").font(.caption)
            default: EmptyView()
            }
            Text(verbatim: item.headline)
        }
        .font(DesignTokens.typeCaption.weight(.semibold))
        .foregroundStyle(outcomeColor)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(env.toolrollThemeColors.surfaceRaised, in: Capsule())
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            Text(verbatim: item.title).font(DesignTokens.typeHeadline).foregroundStyle(DesignTokens.textPrimary).lineLimit(env.dynamicTypeSize.isAccessibilitySize ? nil : 3)
            if let sentence = item.sentence {
                Text(verbatim: sentence).font(DesignTokens.typeCallout).foregroundStyle(.secondary).lineLimit(env.dynamicTypeSize.isAccessibilitySize ? nil : 3)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // Keep one native button and focus target when the card settles into a receipt.
    private var action: some View {
        let colors = env.toolrollThemeColors
        let theme = colors.buttons
        let pair = theme.pair(.primary, accent: env.toolrollButtonAccent, cell: colors.surfaceCell, in: env)
        let words = Text(verbatim: item.action)
            .padding(.vertical, env.dynamicTypeSize.isAccessibilitySize ? DesignTokens.spaceSm : 0)
            .padding(.horizontal, env.dynamicTypeSize.isAccessibilitySize ? DesignTokens.spaceMd : 0)
            .lineLimit(env.dynamicTypeSize.isAccessibilitySize ? nil : 1)
            .minimumScaleFactor(0.85)
        return ThemeButtonStyle().face(words, text: pair.text, theme: theme, inline: false)
            .background(pair.fill, in: env.dynamicTypeSize.isAccessibilitySize
                        ? AnyShape(RoundedRectangle(cornerRadius: DesignTokens.radiusCard)) : theme.outline)
    }
}

public struct LeadTaskRows<Accessory: View>: View {
    @State private var order: [Int] = []
    let items: [LeadTaskMention]
    let open: (LeadTaskMention, Bool) -> Void
    let accessory: (LeadTaskMention) -> Accessory
    @Environment(\.newestLeadTasks) private var newest

    public init(_ items: [LeadTaskMention], open: @escaping (LeadTaskMention, Bool) -> Void,
                @ViewBuilder accessory: @escaping (LeadTaskMention) -> Accessory) {
        self.items = items
        self.open = open
        self.accessory = accessory
    }

    public var body: some View {
        let current = newest ?? LeadTaskMention.newest(items)
        let rows = LeadTaskMention.ordered(items, newest: current, keeping: order)
        let list = rows.count > 1
        VStack(spacing: 0) {
            ForEach(rows) { item in
                let prominent = item.needsAttention(in: current)
                if item.id != rows.first?.id { Divider() }
                HStack(spacing: 0) {
                    LeadTaskButton(item: item, prominent: prominent, inList: list) {
                        open(item, prominent)
                    }
                    if list { accessory(item) }
                }
            }
        }
        .padding(.horizontal, list ? DesignTokens.spaceMd : 0)
        .onChange(of: rows.map(\.id), initial: true) { _, ids in order = ids }
    }
}
