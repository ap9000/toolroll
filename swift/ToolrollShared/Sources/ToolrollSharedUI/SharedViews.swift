import SwiftUI

public struct HairlineDivider: View {
    public let vertical: Bool
    public let color: Color?
    @Environment(\.toolrollLineColor) private var lineColor

    public init(vertical: Bool = false, color: Color? = nil) {
        self.vertical = vertical
        self.color = color
    }

    public var body: some View {
        Rectangle()
            .fill(color ?? lineColor)
            .frame(width: vertical ? 1 : nil, height: vertical ? nil : 1)
    }
}

public struct DiffStatPips: View {
    public let additions: Int
    public let deletions: Int
    public let successColor: Color
    public let dangerColor: Color
    public let neutralColor: Color

    public init(
        additions: Int,
        deletions: Int,
        successColor: Color = ToolrollColor.dynamic(light: 0x1A7348, dark: 0x3DD68C),
        dangerColor: Color = ToolrollColor.dynamic(light: 0xB42318, dark: 0xFF8A7A),
        neutralColor: Color = ToolrollColor.dynamic(light: 0xEFEFEC, dark: 0x242428)
    ) {
        self.additions = additions
        self.deletions = deletions
        self.successColor = successColor
        self.dangerColor = dangerColor
        self.neutralColor = neutralColor
    }

    private var pipColors: [Color] {
        let add = max(0, additions)
        let del = max(0, deletions)
        let total = add + del
        guard total > 0 else { return Array(repeating: neutralColor, count: 5) }
        var greenCount = Int(round((Double(add) / Double(total)) * 5.0))
        var redCount = 5 - greenCount
        if add > 0 && greenCount == 0 { greenCount = 1; redCount = 4 }
        if del > 0 && redCount == 0 { redCount = 1; greenCount = 4 }
        return Array(repeating: successColor, count: greenCount) + Array(repeating: dangerColor, count: redCount)
    }

    public var body: some View {
        HStack(spacing: 2) {
            ForEach(0..<5, id: \.self) { idx in
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(pipColors[idx])
                    .frame(width: 5, height: 5)
            }
        }
        .accessibilityHidden(true)
    }
}

public extension EnvironmentValues {
    @Entry var toolrollScrolling = false
}

extension View {
    @ViewBuilder func trackIndicatorVisibility(_ visible: Binding<Bool>) -> some View {
        let indicator = onAppear { visible.wrappedValue = true }
            .onDisappear { visible.wrappedValue = false }
        if #available(iOS 18, macOS 15, *) {
            indicator.onScrollVisibilityChange(threshold: 0.01) { visible.wrappedValue = $0 }
        } else {
            indicator
        }
    }

    @ViewBuilder func trackScrollMotion(_ moving: Binding<Bool>) -> some View {
        if #available(iOS 18, macOS 15, *) {
            onScrollPhaseChange { _, phase in
                moving.wrappedValue = phase.isScrolling && phase != .tracking
            }
            .onDisappear { moving.wrappedValue = false }
        } else {
            self
        }
    }
}

public struct LivePulseBars: View {
    public var color: Color
    public var height: CGFloat
    public var animate: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var visible = false
    @Environment(\.toolrollScrolling) private var scrolling

    public init(
        color: Color = ToolrollColor.hex(0x8FB4F5),
        height: CGFloat = 11,
        animate: Bool = true
    ) {
        self.color = color
        self.height = height
        self.animate = animate
    }

    public var body: some View {
        Group {
            if animate && !reduceMotion && !scrolling && scenePhase == .active && visible {
                PulsePattern(color: color, height: height, active: true)
            } else {
                PulsePattern(color: color, height: height, active: false)
            }
        }
        .frame(height: height)
        .accessibilityHidden(true)
        .trackIndicatorVisibility($visible)
    }
}

private struct PulsePattern: View {
    let color: Color
    let height: CGFloat
    let active: Bool
    @State private var pulse = false

    var body: some View {
        HStack(alignment: .bottom, spacing: 2.5) {
            bar(scale: pulse ? 0.62 : 1.0, opacity: pulse ? 0.55 : 1.0, delay: 0.0)
            bar(scale: pulse ? 1.0 : 0.68, opacity: pulse ? 1.0 : 0.62, delay: 0.16)
            bar(scale: pulse ? 0.70 : 0.96, opacity: pulse ? 0.58 : 0.95, delay: 0.32)
        }
        .onAppear { if active { pulse = true } }
    }

    private func bar(scale: CGFloat, opacity: Double, delay: Double) -> some View {
        RoundedRectangle(cornerRadius: 1, style: .continuous)
            .fill(color.opacity(opacity))
            .frame(width: 2.5, height: height)
            .scaleEffect(x: 1, y: scale, anchor: .bottom)
            .transformEffect(CGAffineTransform(a: 1, b: 0, c: -0.22, d: 1, tx: 1.5, ty: 0))
            .animation(active ? .easeInOut(duration: 0.95).repeatForever(autoreverses: true).delay(delay) : nil, value: pulse)
    }
}

public struct ToolrollBrandMark: View {
    public var height: CGFloat
    public var color: Color

    public init(
        height: CGFloat = 17,
        color: Color = ToolrollColor.dynamic(light: 0x171717, dark: 0xEDEDED)
    ) {
        self.height = height
        self.color = color
    }

    public var body: some View {
        let scale = height / 20
        HStack(alignment: .center, spacing: 3 * scale) {
            ForEach(0..<3, id: \.self) { index in
                RoundedRectangle(cornerRadius: 1 * scale)
                    .fill(color)
                    .frame(width: 3.5 * scale, height: (index == 1 ? 20 : 13) * scale)
            }
        }
        .frame(width: 16 * scale, height: height)
        .transformEffect(CGAffineTransform(a: 1, b: tan(-10 * .pi / 180), c: 0, d: 1, tx: 0, ty: 8 * scale * tan(10 * .pi / 180)))
        .accessibilityHidden(true)
    }
}

public struct ToolrollBrandTile: View {
    public var size: CGFloat
    public var background: Color
    public var foreground: Color
    public var borderTopOpacity: Double
    public var borderBottomOpacity: Double

    public init(
        size: CGFloat = 64,
        background: Color,
        foreground: Color,
        borderTopOpacity: Double = 0,
        borderBottomOpacity: Double = 0
    ) {
        self.size = size
        self.background = background
        self.foreground = foreground
        self.borderTopOpacity = borderTopOpacity
        self.borderBottomOpacity = borderBottomOpacity
    }

    public var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.26, style: .continuous)
                .fill(background)
                .overlay(
                    RoundedRectangle(cornerRadius: size * 0.26, style: .continuous)
                        .strokeBorder(
                            LinearGradient(
                                colors: [
                                    Color.white.opacity(borderTopOpacity),
                                    Color.white.opacity(borderBottomOpacity),
                                ],
                                startPoint: .top,
                                endPoint: .bottom
                            ),
                            lineWidth: 1
                        )
                )
            HStack(alignment: .center, spacing: size * 0.075) {
                bar(height: size * 0.30)
                bar(height: size * 0.48)
                bar(height: size * 0.30)
            }
            .transformEffect(CGAffineTransform(a: 1, b: 0, c: -0.18, d: 1, tx: size * 0.04, ty: 0))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private func bar(height: CGFloat) -> some View {
        RoundedRectangle(cornerRadius: size * 0.03)
            .fill(foreground)
            .frame(width: size * 0.085, height: height)
    }
}
