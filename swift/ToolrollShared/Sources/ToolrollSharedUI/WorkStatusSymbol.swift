import SwiftUI
import ToolrollShared

/// Pair with visible status text so VoiceOver announces the state once.
public struct WorkStatusSymbol: View {
    private let tone: WorkTone

    public init(_ tone: WorkTone) { self.tone = tone }

    private var color: Color {
        switch tone {
        case .done: NativeTokens.success
        case .failed: NativeTokens.danger
        case .needs: NativeTokens.ink
        case .live: NativeTokens.live
        case .neutral: NativeTokens.muted
        }
    }

    public var body: some View {
        Image(systemName: tone.systemImage).foregroundStyle(color)
            .frame(width: 16)
            .accessibilityHidden(true)
    }
}
