import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.TurboRequest

struct TurboStepCard: View {
    let store: WorkbenchStore
    let threadID: String
    let step: TurboRequest
    let count: Int
    let maxTextHeight: CGFloat
    @State private var expanded = false
    @State private var fullHeight: CGFloat = 0
    @State private var previewHeight: CGFloat = 0
    @State private var problem: String?

    var body: some View {
        let text = TurboStepText(step)
        let sending = store.turboSending.contains(threadID)
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Allow this step?").font(DesignTokens.typeHeadline).accessibilityAddTraits(.isHeader)
                Spacer()
                if count > 1 {
                    Text("1 of \(count)").font(.footnote).monospacedDigit().foregroundStyle(.secondary)
                }
            }
            if expanded {
                ScrollView {
                    stepText(text.full)
                }
                .frame(height: min(fullHeight, maxTextHeight))
            } else {
                stepText(text.preview)
                    .lineLimit(4)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { previewHeight = $0 }
            }
            if text.full != text.preview || fullHeight > previewHeight + 1 {
                Button(expanded ? "Show less" : "Show all") { expanded.toggle() }
                    .buttonStyle(.link)
            }
            Text(verbatim: text.reason)
                .font(.footnote).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            if let problem {
                Text(verbatim: problem).fixedSize(horizontal: false, vertical: true)
                    .foregroundStyle(DesignTokens.statusFailed)
            }
            HStack(spacing: 12) {
                if text.canAllow {
                    Button("Allow once") { answer(.allow) }
                        .buttonStyle(.borderedProminent)
                        .fontWeight(.semibold)
                        .tint(.accentColor)
                    Button("Don't allow") { answer(.deny) }.buttonStyle(.borderless)
                } else {
                    Button("Don't allow") { answer(.deny) }.buttonStyle(.bordered)
                }
                if sending { ProgressView().controlSize(.small).accessibilityLabel("Sending answer") }
            }
            .controlSize(.large)
            .disabled(sending)
        }
        .background(alignment: .topLeading) {
            stepText(text.full)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { fullHeight = $0 }
                .hidden()
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .padding(.horizontal, 24)
        .frame(maxWidth: 868)
        .frame(maxWidth: .infinity)
        .onAppear {
            AccessibilityNotification.Announcement("Allow this step? " + text.reason).post()
        }
    }

    private func stepText(_ value: String) -> some View {
        Text(verbatim: value)
            .font(DesignTokens.typeCallout.monospaced())
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func answer(_ decision: TurboDecision) {
        problem = nil
        Task { problem = await store.answerTurbo(threadID, step: step, decision: decision) }
    }
}
