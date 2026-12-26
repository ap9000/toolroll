import SwiftUI

/// The command a person is about to allow. It scrolls inside `limit`, and says so until its last line has been in view.
public struct CommandScroll<Content: View>: View {
    private let limit: CGFloat
    private let toggle: (title: String, action: () -> Void)?
    private let reduceMotion: Bool
    private let content: Content
    private enum Target { case command, more }
    @FocusState private var focus: Target?
    @AccessibilityFocusState private var accessibilityFocus: Target?
    @State private var height: CGFloat?
    @State private var visible: CGFloat = 0
    @State private var lineHeight: CGFloat = 0
    @State private var hasMore = false
    @State private var position = CommandPosition()
    @Environment(\.displayScale) private var scale
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion

    public init(limit: CGFloat, toggle: (title: String, action: () -> Void)? = nil,
                reduceMotion: Bool = false, @ViewBuilder content: () -> Content) {
        self.limit = limit
        self.toggle = toggle
        self.reduceMotion = reduceMotion
        self.content = content()
    }

    #if os(macOS)
    private let rowHeight: CGFloat = 28
    private let commandFont = Font.callout.monospaced()
    #else
    private let rowHeight: CGFloat = 44
    private let commandFont = Font.body.monospaced()
    #endif

    public var body: some View {
        ScrollViewReader { proxy in
            VStack(alignment: .leading, spacing: 0) {
                ScrollView {
                    content
                        .font(commandFont)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityElement(children: .combine)
                        .accessibilityFocused($accessibilityFocus, equals: .command)
                        .onGeometryChange(for: CGRect.self, of: { $0.frame(in: .named("command")) }) { frame in
                            position.top = -frame.minY
                            if height != frame.height { height = frame.height }
                            updateCue(bottom: frame.maxY, viewport: visible)
                        }
                        .id("command")
                }
                .coordinateSpace(.named("command"))
                .scrollBounceBehavior(.basedOnSize)
                .modifier(CommandHeight(limit: min(limit, height ?? limit)))
                .focusable()
                .focused($focus, equals: .command)
                .accessibilityIdentifier("turbo.command")
                .background {
                    Text(verbatim: "M").font(commandFont).fixedSize().hidden()
                        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { lineHeight = $0 }
                }
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { size in
                    visible = size
                    updateCue(bottom: (height ?? 0) - position.top, viewport: size)
                }
                if (height ?? 0) > visible || toggle != nil {
                    HStack {
                        if let toggle { Button(toggle.title, action: toggle.action).modifier(CommandLink()) }
                        Spacer(minLength: 8)
                        if hasMore {
                            Button("More below") {
                                guard let height, height > visible, lineHeight > 0 else { return }
                                let anchor = position.nextAnchor(height: height, visible: visible, lineHeight: lineHeight)
                                focus = .more
                                accessibilityFocus = .more
                                withAnimation(reduceMotion || systemReduceMotion ? nil : .easeOut(duration: 0.2)) {
                                    proxy.scrollTo("command", anchor: anchor)
                                }
                            }
                            .modifier(CommandLink())
                            .focused($focus, equals: .more)
                            .accessibilityFocused($accessibilityFocus, equals: .more)
                        }
                    }
                    // The row keeps its height when the cue is gone, so the answer buttons never move under a finger.
                    .frame(minHeight: rowHeight)
                }
            }
        }
    }

    private func updateCue(bottom: CGFloat, viewport: CGFloat) {
        let more = (bottom * scale).rounded() > (viewport * scale).rounded()
        guard hasMore != more else { return }
        if !more {
            if focus == .more { focus = .command }
            if accessibilityFocus == .more { accessibilityFocus = .command }
        }
        hasMore = more
    }
}

// Keep the precise manual scroll offset without invalidating the view on every scroll tick.
private final class CommandPosition {
    var top: CGFloat = 0

    func nextAnchor(height: CGFloat, visible: CGFloat, lineHeight: CGFloat) -> UnitPoint {
        let target = max(0, top) + max(1, visible - lineHeight)
        // scrollTo aligns the same fraction of the content and viewport, so the travel is their difference.
        return UnitPoint(x: 0, y: min(1, target / (height - visible)))
    }
}

private struct CommandHeight: ViewModifier {
    let limit: CGFloat
    func body(content: Content) -> some View {
        #if os(macOS)
        content.frame(maxHeight: limit)
        #else
        content.frame(height: limit)
        #endif
    }
}

private struct CommandLink: ViewModifier {
    func body(content: Content) -> some View {
        #if os(macOS)
        content.buttonStyle(.plain).font(.callout.weight(.medium)).foregroundStyle(.primary).frame(minHeight: 28).contentShape(Rectangle())
        #else
        content.buttonStyle(.borderless).font(.callout).frame(minHeight: 44).contentShape(Rectangle())
        #endif
    }
}
