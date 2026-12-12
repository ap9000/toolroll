import SwiftUI
import ToolrollShared

/// Pair with visible status text so VoiceOver announces the state once.
public struct WorkStatusSymbol: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private let tone: WorkTone
    private let animate: Bool

    public init(_ tone: WorkTone, animate: Bool = true) {
        self.tone = tone
        self.animate = animate
    }

    private var color: Color {
        switch tone {
        case .done: NativeTokens.live
        case .failed: NativeTokens.danger
        case .needs: NativeTokens.ink
        case .live: NativeTokens.live
        case .neutral: NativeTokens.muted
        }
    }

    public var body: some View {
        Image(systemName: tone.systemImage).foregroundStyle(color)
            .font(.caption.weight(.semibold))
            .symbolEffect(.pulse, options: .repeating, isActive: tone == .live && animate && !reduceMotion)
            .frame(width: 16)
            .accessibilityHidden(true)
    }
}
