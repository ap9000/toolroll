import SwiftUI
import ToolrollShared

public extension WorkTone {
    var systemImage: String {
        switch self {
        case .needs: Vocabulary.Status.needsYou.sf
        case .live: Vocabulary.Status.building.sf
        case .done: Vocabulary.Status.complete.sf
        case .failed: Vocabulary.Status.failed.sf
        case .neutral: Vocabulary.Status.waiting.sf
        }
    }
}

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
        case .done: DesignTokens.statusDone
        case .failed: DesignTokens.statusFailed
        case .needs: DesignTokens.statusNeeds
        case .live: DesignTokens.statusWorking
        case .neutral: DesignTokens.textSecondary
        }
    }

    public var body: some View {
        Group {
            if tone == .live && animate && !reduceMotion {
                ProgressView().controlSize(.mini).tint(color)
            } else {
                Image(systemName: tone.systemImage).foregroundStyle(color).font(.caption.weight(.semibold))
            }
        }
        .frame(width: 16)
        .accessibilityHidden(true)
    }
}
