import SwiftUI
import ToolrollShared

/// An agent's plan on iPhone and Mac: how far it is at a glance, then each step with the current one in bold.
/// The web draws the same view (`LivePlan` in src/browser/live-task.tsx).
public struct PlanProgress: View {
    public struct Step: Equatable, Sendable {
        let text: String
        let status: String
        public init(text: String, status: String) {
            self.text = text
            self.status = status
        }
    }

    private let steps: [Step]
    private let asking: Bool
    @State private var open: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(_ steps: [Step], asking: Bool = false, startsOpen: Bool = true) {
        self.steps = steps
        self.asking = asking
        _open = State(initialValue: startsOpen)
    }

    private var current: WorkTone { asking ? .needs : .live }

    private func color(_ step: Step) -> Color {
        switch step.status {
        case "done": DesignTokens.statusDone
        case "active": asking ? DesignTokens.statusNeeds : DesignTokens.statusWorking
        default: DesignTokens.surfaceRaised
        }
    }

    private func words(_ step: Step) -> String {
        switch step.status {
        case "done": "Done"
        case "active": asking ? "Waiting for you" : "Now"
        default: "To do"
        }
    }

    public var body: some View {
        let done = steps.count { $0.status == "done" }
        VStack(alignment: .leading, spacing: 10) {
            Button {
                withAnimation(reduceMotion ? nil : .snappy(duration: 0.25)) { open.toggle() }
            } label: {
                VStack(spacing: 8) {
                    HStack(alignment: .firstTextBaseline) {
                        Text("Plan").fontWeight(.semibold)
                        Spacer()
                        Text("\(done) of \(steps.count) done").monospacedDigit().foregroundStyle(.secondary)
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(open ? 90 : 0))
                    }
                    HStack(spacing: 4) {
                        ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                            Capsule().fill(color(step)).frame(height: 5)
                        }
                    }
                }
                .font(.subheadline)
                .padding(.vertical, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("Plan, \(done) of \(steps.count) done"))
            .accessibilityHint(Text(open ? "Hides the steps" : "Shows the steps"))

            if open {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(steps.enumerated()), id: \.offset) { index, step in
                        if index > 0 { Divider() }
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            Group {
                                if step.status == "done" || step.status == "active" {
                                    StatusGlyph(step.status == "done" ? .done : current, animate: false, size: 18)
                                } else {
                                    Image(systemName: "circle").font(.system(size: 16)).foregroundStyle(DesignTokens.statusNeutral)
                                }
                            }
                            .frame(width: 20)
                            .accessibilityHidden(true)
                            Text(verbatim: step.text)
                                .fontWeight(step.status == "active" ? .semibold : .regular)
                                .foregroundStyle(step.status == "done" ? .secondary : .primary)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 0)
                        }
                        .padding(.vertical, 10)
                        .accessibilityElement(children: .combine)
                        .accessibilityValue(Text(words(step)))
                    }
                }
                .font(.subheadline)
            }
        }
    }
}
