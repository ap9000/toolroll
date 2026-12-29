import SwiftUI

// Each page gets its natural height. Only the selected one sizes the viewport,
// including on the first layout after a reorder, a font change or a new result.
private struct CardPages: Layout {
    let selected: Int

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard subviews.indices.contains(selected) else { return .zero }
        let page = subviews[selected].sizeThatFits(.unspecified)
        return CGSize(width: page.width * CGFloat(subviews.count), height: page.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard !subviews.isEmpty else { return }
        let width = bounds.width / CGFloat(subviews.count)
        for index in subviews.indices {
            subviews[index].place(at: CGPoint(x: bounds.minX + width * CGFloat(index), y: bounds.minY),
                                  anchor: .topLeading, proposal: .init(width: width, height: nil))
        }
    }
}

/// Paging follows identity when the inbox reorders. Only the visible card is read by VoiceOver.
public struct HomePager<Item: Identifiable, Card: View>: View where Item.ID == String {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollThemeColors) private var themeColors
    @Environment(\.toolrollScrolling) private var scrolling
    @State private var paging = false
    @Binding private var selection: String?
    private let items: [Item]
    private let animate: Bool
    private let card: (Item) -> Card

    public init(_ items: [Item], selection: Binding<String?>, animate: Bool = true, @ViewBuilder card: @escaping (Item) -> Card) {
        self.items = items
        self._selection = selection
        self.animate = animate
        self.card = card
    }

    public var body: some View {
        if items.count > 1 {
            let index = items.firstIndex { $0.id == selection } ?? 0
            VStack(spacing: 4) {
                HStack {
                    Spacer()
                    arrow("Previous card", icon: Vocabulary.Symbols.back, to: index - 1)
                    Text("\(index + 1) / \(items.count)")
                        .font(.footnote.monospacedDigit()).foregroundStyle(DesignTokens.textSecondary)
                        .accessibilityLabel("Card \(index + 1) of \(items.count)")
                    arrow("Next card", icon: Vocabulary.Symbols.next, to: index + 1)
                }
                ScrollView(.horizontal) {
                    CardPages(selected: index) {
                        ForEach(items) { item in
                            let visible = item.id == items[index].id
                            card(item)
                                .fixedSize(horizontal: false, vertical: true)
                                .containerRelativeFrame(.horizontal)
                                .environment(\.toolrollScrolling, scrolling || paging || !visible)
                                .accessibilityHidden(!visible)
                                .allowsHitTesting(visible)
                                .id(item.id)
                        }
                    }
                    .scrollTargetLayout()
                }
                .scrollIndicators(.hidden)
                .scrollTargetBehavior(.paging)
                .scrollPosition(id: $selection, anchor: .center)
                .trackScrollMotion($paging)
                .clipped()
            }
        } else if let first = items.first {
            card(first)
        }
    }

    private func arrow(_ name: String, icon: String, to index: Int) -> some View {
        Button {
            guard items.indices.contains(index) else { return }
            let still = reduceMotion || !animate || scrolling || paging
            withAnimation(still ? nil : .spring(response: DesignTokens.motionPage, dampingFraction: 1)) {
                selection = items[index].id
            }
        } label: {
            Image(systemName: icon)
                #if os(iOS)
                .frame(width: 44, height: 44)
                #else
                .frame(width: 32, height: 32)
                #endif
                .background(themeColors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!items.indices.contains(index))
        .accessibilityLabel(name)
    }
}
