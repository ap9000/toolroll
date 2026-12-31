import SwiftUI

/// One row the arrow keys can stop at, and what Return does there.
public struct ChoiceKey {
    public let id: String
    let act: () -> Void

    public init(_ id: String, act: @escaping () -> Void) {
        self.id = id
        self.act = act
    }

    /// The row `by` places on from `id`, stopping at either end. With nothing highlighted, the first or the last one.
    static func step(_ ids: [String], from id: String?, by: Int) -> String? {
        guard let at = id.flatMap(ids.firstIndex) else { return by > 0 ? ids.first : ids.last }
        return ids[min(max(at + by, 0), ids.count - 1)]
    }
}

public extension View {
    /// The arrow keys move the highlight through `keys`, and Return chooses the highlighted one.
    func choiceKeys(_ keys: [ChoiceKey], highlighted: Binding<String?>) -> some View {
        modifier(ChoiceKeys(keys: keys, highlighted: highlighted))
    }

    /// A row's fill while the pointer is on it, the arrow keys are at it, or it is the chosen one.
    func choiceFill(selected: Bool, highlighted: Bool) -> some View {
        modifier(ChoiceFill(selected: selected, highlighted: highlighted))
    }
}

private struct ChoiceKeys: ViewModifier {
    let keys: [ChoiceKey]
    @Binding var highlighted: String?
    @FocusState private var focused: Bool

    func body(content: Content) -> some View {
        #if os(macOS)
        content
            .focusable()
            .focusEffectDisabled()
            .focused($focused)
            .onAppear { focused = true }
            .onKeyPress(.downArrow) { move(1) }
            .onKeyPress(.upArrow) { move(-1) }
            .onKeyPress(.return) {
                guard let key = keys.first(where: { $0.id == highlighted }) else { return .ignored }
                key.act()
                return .handled
            }
        #else
        content
        #endif
    }

    private func move(_ by: Int) -> KeyPress.Result {
        guard let next = ChoiceKey.step(keys.map(\.id), from: highlighted, by: by) else { return .ignored }
        highlighted = next
        return .handled
    }
}

private struct ChoiceFill: ViewModifier {
    let selected: Bool
    let highlighted: Bool
    @State private var hovered = false
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.isEnabled) private var enabled

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: DesignTokens.Radius.small, style: .continuous)
        content
            .background(selected ? colors.surfaceRaised : enabled && (hovered || highlighted) ? colors.surfaceRaised.opacity(0.85) : .clear, in: shape)
            .contentShape(shape)
            .onHover { hovered = $0 }
    }
}
