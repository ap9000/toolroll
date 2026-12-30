import SwiftUI
import ToolrollSharedUI

/// Says how something the person came for was settled, above what the task asks now.
struct TaskArrivalReceipt: View {
    let words: String

    var body: some View {
        Label { Text(verbatim: words).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: "checkmark").accessibilityHidden(true) }
            .font(.subheadline)
            .foregroundStyle(DesignTokens.textSecondaryOpaque)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("task.arrival")
    }
}
