import SwiftUI
import ToolrollShared

/// The agent's own checklist, distinct from the stages of a task.
public struct PlanProgress: View {
    public struct Step: Equatable, Sendable {
        public let text: String
        public let status: String
        public init(text: String, status: String) {
            self.text = text
            self.status = status
        }
    }

    private let steps: [Step]
    private let title: String
    private let asking: Bool
    private let paused: Bool
    @State private var open: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollScrolling) private var scrolling
    @Environment(\.dynamicTypeSize) private var type

    public static func title(agent: String?) -> String {
        agent.map { "\($0)’s steps" } ?? "Steps"
    }

    public init(_ steps: [Step], agent: String? = nil, asking: Bool = false, paused: Bool = false, startsOpen: Bool = true) {
        self.steps = steps
        self.title = Self.title(agent: agent)
        self.asking = asking
        self.paused = paused
        _open = State(initialValue: startsOpen)
    }

    private var secondaryInk: Color { .primary.opacity(0.74) }

    private func color(_ step: Step) -> Color {
        switch step.status {
        case "done": DesignTokens.tint
        case "active": asking ? DesignTokens.statusNeeds : DesignTokens.tint
        default: DesignTokens.surfaceRaised
        }
    }

    private func words(_ step: Step) -> String {
        switch step.status {
        case "done": "Done"
        case "active": asking ? "Waiting for you" : paused ? "Last in progress" : "Now"
        case "blocked": "Blocked"
        default: "To do"
        }
    }

    @ViewBuilder
    private func mark(_ step: Step) -> some View {
        switch step.status {
        case "done":
            Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(secondaryInk)
        case "active" where asking:
            StatusGlyph(.needs, animate: false, size: 18)
        case "active":
            ActiveStepSpinner(paused: paused)
        case "blocked":
            Image(systemName: "exclamationmark.triangle")
        default:
            Circle().fill(DesignTokens.statusNeutral).frame(width: 5, height: 5)
        }
    }

    public var body: some View {
        let done = steps.count { $0.status == "done" }
        let header = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(reduceMotion || scrolling ? nil : .spring(response: DesignTokens.motionPage, dampingFraction: 1)) { open.toggle() }
            } label: {
                VStack(spacing: 10) {
                    header {
                        Text(verbatim: title).fontWeight(.semibold).frame(maxWidth: .infinity, alignment: .leading)
                        Text("\(done) of \(steps.count) done").font(.subheadline).monospacedDigit().foregroundStyle(secondaryInk)
                        #if os(macOS)
                        Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(open ? 90 : 0))
                        #endif
                    }
                    HStack(spacing: 4) {
                        ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                            HStack(spacing: 0) {
                                color(step)
                                if step.status == "active" && !asking { DesignTokens.surfaceRaised }
                            }
                            .frame(height: 5).clipShape(Capsule())
                        }
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, 6)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text("\(title), \(done) of \(steps.count) done"))
            .accessibilityHint(Text(open ? "Hides the steps" : "Shows the steps"))

            if open {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(steps.enumerated()), id: \.offset) { _, step in
                        HStack(spacing: 12) {
                            mark(step).frame(minWidth: 20).accessibilityHidden(true)
                            Text(verbatim: step.text)
                                .fontWeight(step.status == "active" ? .semibold : .regular)
                                .foregroundStyle(step.status == "done" ? secondaryInk : .primary)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(.vertical, 9)
                        .accessibilityElement(children: .combine)
                        .accessibilityValue(Text(words(step)))
                    }
                }
            }
        }
        .font(.callout)
    }
}

private struct ActiveStepSpinner: View {
    let paused: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var visible = false
    @Environment(\.toolrollScrolling) private var scrolling

    private var shouldSpin: Bool {
        !paused && !reduceMotion && !scrolling && scenePhase == .active && visible
    }

    var body: some View {
        Circle()
            .stroke(DesignTokens.tint.opacity(0.25), lineWidth: 2)
            .overlay {
                if shouldSpin {
                    SpinningArc()
                } else {
                    Self.arc.rotationEffect(.degrees(-90))
                }
            }
            .frame(width: 15, height: 15)
            .trackIndicatorVisibility($visible)
    }

    private static var arc: some View {
        Circle().trim(from: 0, to: 0.25)
            .stroke(DesignTokens.tint, style: StrokeStyle(lineWidth: 2, lineCap: .round))
    }

    private struct SpinningArc: View {
        @State private var turn = false

        var body: some View {
            ActiveStepSpinner.arc
                .rotationEffect(.degrees(turn ? 270 : -90))
                .onAppear {
                    withAnimation(.linear(duration: DesignTokens.motionWorking).repeatForever(autoreverses: false)) {
                        turn = true
                    }
                }
        }
    }
}
