import SwiftUI
import ToolrollShared

/// Pair with visible status text so VoiceOver announces the state once.
public struct WorkStatusSymbol: View {
    private let tone: WorkTone
    private let animate: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(_ tone: WorkTone, animate: Bool = true) {
        self.tone = tone
        self.animate = animate
    }

    private var color: Color {
        switch tone {
        case .done: .green
        case .failed: .red
        case .needs: .primary
        case .live: .accentColor
        case .neutral: .secondary
        }
    }

    public var body: some View {
        Group {
            if tone == .live && animate && !reduceMotion {
                ProgressView().controlSize(.mini)
            } else {
                Image(systemName: tone.systemImage).foregroundStyle(color)
            }
        }
        .frame(width: 16)
        .accessibilityHidden(true)
    }
}
