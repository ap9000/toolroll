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
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .body) private var scaledSize: CGFloat = 16
    @State private var activeBounce: Int = 0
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
        tone == .needs ? DesignTokens.statusOnNeeds : DesignTokens.statusOnFill
    }

    private var symbolScale: CGFloat {
        switch tone {
        case .live: 0.56
        case .needs: 0.56
        case .failed: 0.52
        case .done: 0.50
        case .neutral: 0
        }
    }

    private var symbolYOffset: CGFloat {
        tone == .failed ? -scaledSize * 0.03 : 0
    }

    public var body: some View {
        if let symbol = tone.systemImage {
            ZStack {
                Circle()
                    .fill(circleColor)
                symbolView(symbol)
            }
            .frame(width: scaledSize, height: scaledSize)
            .accessibilityHidden(true)
        }
    }

    @ViewBuilder
    private func symbolView(_ symbol: String) -> some View {
        let base = Image(systemName: symbol)
            .font(.system(size: max(8, scaledSize * symbolScale), weight: .bold))
            .foregroundStyle(symbolColor)
            .offset(y: symbolYOffset)

        if tone == .live {
            base.symbolEffect(.variableColor.iterative, options: .repeating, isActive: animate && !reduceMotion)
        } else if tone == .needs && animate && !reduceMotion {
            base
                .symbolEffect(.bounce, value: activeBounce)
                .onAppear {
                    if bounce > activeBounce {
                        Task { @MainActor in activeBounce = bounce }
                    }
                }
                .onChange(of: bounce) { _, next in
                    if next > activeBounce {
                        activeBounce = next
                    }
                }
        } else {
            base
        }
    }
}

public typealias WorkStatusSymbol = StatusGlyph
