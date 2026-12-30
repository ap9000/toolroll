import SwiftUI
import ToolrollShared

public struct FeedbackCount: View {
    private let note: FeedbackNote

    public init(_ note: FeedbackNote) {
        self.note = note
    }

    public var body: some View {
        if let status = note.status {
            Text(verbatim: status)
                .font(DesignTokens.typeFootnote)
                .monospacedDigit()
                .foregroundStyle(note.tooLong ? DesignTokens.textPrimary : DesignTokens.textSecondary)
                .fontWeight(note.tooLong ? .semibold : .regular)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
