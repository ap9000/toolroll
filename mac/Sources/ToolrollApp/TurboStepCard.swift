import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.TurboRequest

struct TurboStepCard: View {
    let store: WorkbenchStore
    let threadID: String
    let step: TurboRequest
    let count: Int
    private static let commandLimit: CGFloat = 120 // Eight callout lines.
    @State private var commandHeight = commandLimit
    @State private var problem: String?

    var body: some View {
        let text = TurboStepText(step)
        let sending = store.turboSending.contains(threadID)
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Allow this step?").font(.headline).accessibilityAddTraits(.isHeader)
                Spacer()
                if count > 1 {
                    Text("1 of \(count)").font(.footnote).monospacedDigit().foregroundStyle(.primary.opacity(0.8))
                }
            }
            ScrollView {
                Text(verbatim: text.full)
                    .font(.callout.monospaced())
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { commandHeight = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(maxHeight: min(commandHeight, Self.commandLimit))
            Text(verbatim: text.reason)
                .font(.callout).foregroundStyle(.primary.opacity(0.8))
                .fixedSize(horizontal: false, vertical: true)
            if let problem {
                Text(verbatim: problem).fixedSize(horizontal: false, vertical: true)
                    .foregroundStyle(ToolrollPalette.danger)
            }
            HStack(spacing: 12) {
                if text.canAllow {
                    Button("Allow once") { answer(.allow) }
                        .buttonStyle(ThemeButtonStyle(.primary, compact: false))
                }
                Button("Don't allow") { answer(.deny) }
                    .buttonStyle(ThemeButtonStyle(.secondary, compact: false))
                if sending { ProgressView().controlSize(.small).accessibilityLabel("Sending answer") }
            }
            .controlSize(.large)
            .disabled(sending)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .padding(.horizontal, 24)
        // The split view probes at zero width. Measure wrapped text at the smallest chat width.
        .frame(minWidth: 320, maxWidth: 868)
        .frame(maxWidth: .infinity)
        .onAppear {
            AccessibilityNotification.Announcement("Allow this step? " + text.preview + ". " + text.reason).post()
        }
    }

    private func answer(_ decision: TurboDecision) {
        problem = nil
        Task { problem = await store.answerTurbo(threadID, step: step, decision: decision) }
    }
}
