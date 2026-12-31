import SwiftUI
import ToolrollShared

public extension WorkTone {
    var systemImage: String? {
        switch self {
        case .needs: Vocabulary.Status.needsYou.sf
        case .live: Vocabulary.Status.building.sf
        case .done: Vocabulary.Status.complete.sf
        case .failed: Vocabulary.Status.failed.sf
        case .neutral: nil
        }
    }
}

/// One status glyph across Mac and iPhone: an SF Symbol inside a small filled circle
/// driven by `DesignTokens`. Idle (`.neutral`) renders no glyph.
/// Pair with visible status text so VoiceOver announces the state once.
public struct StatusGlyph: View {
    @ScaledMetric(relativeTo: .body) private var scaledSize: CGFloat = 16
    private let tone: WorkTone
    private let animate: Bool
    private let bounce: Int

    public init(_ tone: WorkTone, animate: Bool = true, bounce: Int = 0, size: CGFloat = 16) {
        self.tone = tone
        self.animate = animate
        self.bounce = bounce
        self._scaledSize = ScaledMetric(wrappedValue: size, relativeTo: .body)
    }

    public init(tone: WorkTone, animate: Bool = true, bounce: Int = 0, size: CGFloat = 16) {
        self.init(tone, animate: animate, bounce: bounce, size: size)
    }

    public init(state kind: WorkStatusKind, animate: Bool = true, bounce: Int = 0, size: CGFloat = 16) {
        self.init(kind.workTone, animate: animate, bounce: bounce, size: size)
    }

    private var circleColor: Color {
        switch tone {
        case .live: DesignTokens.statusWorking
        case .needs: DesignTokens.statusNeeds
        case .failed: DesignTokens.statusFailed
        case .done: DesignTokens.statusDone
        case .neutral: .clear
        }
    }

    private var symbolColor: Color {
        circleColor
    }

    private var symbolScale: CGFloat {
        switch tone {
        case .live: 0.56
        case .needs: 0.56
        case .failed: 0.52
        case .done: 0.52
        case .neutral: 0
        }
    }

    private var symbolYOffset: CGFloat {
        tone == .failed ? -scaledSize * 0.03 : 0
    }

    public var body: some View {
        if tone == .live {
            ActiveWorkRing(
                size: max(12, scaledSize * 0.88),
                lineWidth: max(1.5, scaledSize * 0.11),
                color: circleColor,
                animate: animate
            )
            .frame(width: scaledSize, height: scaledSize)
        } else if let symbol = tone.systemImage {
            ZStack {
                Circle()
                    .fill(circleColor.opacity(0.16))
                Circle()
                    .strokeBorder(circleColor.opacity(0.42), lineWidth: 1)
                symbolView(symbol)
            }
            .frame(width: scaledSize, height: scaledSize)
            .accessibilityHidden(true)
        }
    }

    @ViewBuilder
    private func symbolView(_ symbol: String) -> some View {
        let image = Image(systemName: symbol)
            .font(.system(size: max(8, scaledSize * symbolScale), weight: .bold))
            .foregroundStyle(symbolColor)
            .offset(y: symbolYOffset)
        if tone == .live {
            image.modifier(LiveStatusPulse(animate: animate))
        } else if tone == .needs && animate && bounce > 0 {
            image.modifier(RequestBounce(count: bounce, distance: scaledSize * 0.12))
        } else {
            image
        }
    }
}

// Plain opacity avoids compiling a Metal pipeline when the first live row scrolls into view.
private struct LiveStatusPulse: ViewModifier {
    let animate: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var dimmed = false

    private var shouldPulse: Bool { animate && !reduceMotion }

    func body(content: Content) -> some View {
        content
            .opacity(shouldPulse && dimmed ? 0.45 : 1)
            .onAppear { updatePulse(shouldPulse) }
            .onDisappear { dimmed = false }
            .onChange(of: shouldPulse) { _, active in updatePulse(active) }
    }

    private func updatePulse(_ active: Bool) {
        if active {
            withAnimation(.easeInOut(duration: DesignTokens.motionWorking / 2).repeatForever(autoreverses: true)) {
                dimmed = true
            }
        } else {
            withAnimation(nil) {
                dimmed = false
            }
        }
    }
}

private struct RequestBounce: ViewModifier {
    let count: Int
    let distance: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var activeBounce = 0

    func body(content: Content) -> some View {
        if reduceMotion {
            content
        } else {
            content
                .keyframeAnimator(initialValue: CGFloat.zero, trigger: activeBounce) { image, offset in
                    image.offset(y: offset)
                } keyframes: { _ in
                    CubicKeyframe(-distance, duration: DesignTokens.motionFast)
                    CubicKeyframe(CGFloat.zero, duration: DesignTokens.motionFast)
                }
                .task(id: count) {
                    if count > activeBounce { activeBounce = count }
                }
        }
    }
}

public typealias WorkStatusSymbol = StatusGlyph
