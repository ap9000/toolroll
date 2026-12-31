import SwiftUI
import ToolrollSharedUI

struct ComposerChoice: Identifiable {
    let id: String
    let title: String
    let icon: String
    let detail: String?
    let selected: Bool
    let disabled: Bool
    let inside: [ComposerChoice]
    let act: () -> Void

    init(_ id: String, _ title: String, icon: String, detail: String? = nil, selected: Bool = false, disabled: Bool = false,
         inside: [ComposerChoice] = [], act: @escaping () -> Void = {}) {
        self.id = id
        self.title = title
        self.icon = icon
        self.detail = detail
        self.selected = selected
        self.disabled = disabled
        self.inside = inside
        self.act = act
    }
}

struct ComposerChoices: View {
    var heading: String?
    let groups: [[ComposerChoice]]
    let close: () -> Void
    @State private var open: Set<String> = []
    @State private var highlighted: String?

    private struct Line: Identifiable {
        let choice: ComposerChoice
        let inset: Bool
        var id: String { choice.id }
    }

    private var lines: [[Line]] {
        groups.map { group in
            group.flatMap { choice in
                [Line(choice: choice, inset: false)] + (open.contains(choice.id) && !choice.disabled ? choice.inside.map { Line(choice: $0, inset: true) } : [])
            }
        }
    }

    private var height: CGFloat {
        let rows = lines.reduce(0) { $0 + $1.count } + (heading == nil ? 0 : 1)
        return CGFloat(rows) * DesignTokens.space3xl + CGFloat(groups.count - 1) * (DesignTokens.spaceSm + 1) + 2 * DesignTokens.spaceSm
    }

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if let heading {
                        Text(verbatim: heading).font(DesignTokens.typeHeadline)
                            .padding(.horizontal, DesignTokens.spaceSm)
                            .frame(height: DesignTokens.space3xl)
                            .accessibilityAddTraits(.isHeader)
                    }
                    ForEach(Array(lines.enumerated()), id: \.offset) { at, group in
                        if at > 0 { Divider().padding(.vertical, DesignTokens.spaceXs) }
                        ForEach(group) { line in row(line) }
                    }
                }
                .choiceKeys(lines.joined().filter { !$0.choice.disabled }.map { line in ChoiceKey(line.id) { pick(line.choice) } }, highlighted: $highlighted)
                .padding(DesignTokens.spaceSm)
            }
            .scrollBounceBehavior(.basedOnSize)
            .onChange(of: highlighted) { _, id in if let id { proxy.scrollTo(id) } }
        }
        .frame(width: 280, height: min(height, 400))
    }

    private func pick(_ choice: ComposerChoice) {
        guard choice.inside.isEmpty else {
            open.formSymmetricDifference([choice.id])
            return
        }
        close()
        choice.act()
    }

    private func row(_ line: Line) -> some View {
        let choice = line.choice, shown = open.contains(choice.id)
        return Button { pick(choice) } label: {
            HStack(spacing: DesignTokens.spaceSm) {
                Image(systemName: choice.icon)
                    .foregroundStyle(choice.selected ? ToolrollPalette.tint : ToolrollPalette.muted)
                    .frame(width: DesignTokens.spaceXl)
                Text(verbatim: choice.title).fontWeight(choice.selected ? .semibold : .regular)
                    .foregroundStyle(ToolrollPalette.ink).lineLimit(1).truncationMode(.middle)
                Spacer(minLength: DesignTokens.spaceXs)
                if let detail = choice.detail {
                    Text(verbatim: detail).font(DesignTokens.typeFootnote).foregroundStyle(ToolrollPalette.muted).lineLimit(1).truncationMode(.middle)
                }
                if choice.selected || !choice.inside.isEmpty {
                    Image(systemName: choice.selected ? "checkmark" : shown ? "chevron.down" : "chevron.right")
                        .font(DesignTokens.typeFootnote.weight(.semibold))
                        .foregroundStyle(choice.selected ? ToolrollPalette.tint : ToolrollPalette.muted)
                }
            }
            .font(DesignTokens.typeBody)
            .padding(.leading, line.inset ? DesignTokens.spaceSm : 0)
            .padding(.horizontal, DesignTokens.spaceSm)
            .frame(height: DesignTokens.space3xl)
            .choiceFill(selected: choice.selected, highlighted: highlighted == choice.id)
        }
        .buttonStyle(.plain)
        .disabled(choice.disabled)
        .help(choice.title)
        .id(choice.id)
        .accessibilityLabel(choice.title)
        .accessibilityValue(choice.inside.isEmpty ? choice.detail ?? "" : shown ? "Open" : "Closed")
        .accessibilityAddTraits(choice.selected ? .isSelected : [])
        .accessibilityIdentifier("choice." + choice.id)
    }
}
