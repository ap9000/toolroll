import SwiftUI

/// The command a person is about to allow. It scrolls inside `limit`, and says so until its last line has been in view.
public struct CommandScroll<Content: View>: View {
    private let limit: CGFloat
    private let toggle: (title: String, action: () -> Void)?
    private let content: Content
    @State private var height: CGFloat?
    @State private var visible: CGFloat = 0
    @State private var bottom: CGFloat = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(limit: CGFloat, toggle: (title: String, action: () -> Void)? = nil, @ViewBuilder content: () -> Content) {
        self.limit = limit
        self.toggle = toggle
        self.content = content()
    }

    private var rowHeight: CGFloat {
        #if os(macOS)
        28
        #else
        44
        #endif
    }

    public var body: some View {
        let overflows = (height ?? 0) > visible + 1
        let more = overflows && bottom > visible + 4
        ScrollViewReader { proxy in
            VStack(alignment: .leading, spacing: 0) {
                ScrollView {
                    content
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { height = $0 }
                        .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .named("command")).maxY }) { bottom = $0 }
                        .id("command")
                }
                .coordinateSpace(.named("command"))
                .scrollBounceBehavior(.basedOnSize)
                .modifier(CommandHeight(limit: min(limit, height ?? limit)))
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { visible = $0 }
                if overflows || toggle != nil {
                    HStack {
                        if let toggle { Button(toggle.title, action: toggle.action).modifier(CommandLink()) }
                        Spacer(minLength: 8)
                        if more {
                            Button("More below") {
                                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { proxy.scrollTo("command", anchor: .bottom) }
                            }
                            .modifier(CommandLink())
                        }
                    }
                    // The row keeps its height when the cue is gone, so the answer buttons never move under a finger.
                    .frame(minHeight: rowHeight)
                }
            }
        }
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
