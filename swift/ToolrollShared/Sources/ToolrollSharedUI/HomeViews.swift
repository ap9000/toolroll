import SwiftUI
import ToolrollShared

public struct HomeGreeting: View {
    public init() {}

    public var body: some View {
        TimelineView(.everyMinute) { context in
            let hour = Calendar.current.component(.hour, from: context.date)
            Text(hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening")
                .font(.system(.largeTitle, design: .serif, weight: .medium))
                .accessibilityAddTraits(.isHeader)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

public struct WorkMetadata: View {
    private let changes: HomeChanges?
    private let context: String

    public init(_ changes: HomeChanges?, project: String?, age: String?) {
        self.changes = changes
        context = [project, age?.replacingOccurrences(of: " ago", with: "")]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    public var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            if let changes {
                Text("+\(changes.added)").foregroundStyle(NativeTokens.success)
                    .accessibilityLabel("\(changes.added) additions")
                Text("−\(changes.removed)").foregroundStyle(NativeTokens.danger)
                    .accessibilityLabel("\(changes.removed) deletions")
                if !context.isEmpty { Text("·").accessibilityHidden(true) }
            }
            if !context.isEmpty {
                Text(verbatim: context).lineLimit(1).truncationMode(.middle).layoutPriority(-1)
            }
        }
        .font(.footnote.monospacedDigit())
        .lineLimit(1)
        .accessibilityElement(children: .combine)
    }
}

/// A highlight sweeps over the letters. The underlying label stays readable throughout.
public struct WorkingLabel: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @State private var sweep = false
    private let animate: Bool

    public init(animate: Bool = true) { self.animate = animate }

    public var body: some View {
        let label = Text("Working…").font(.footnote.weight(.medium))
        label.foregroundStyle(NativeTokens.muted)
            .overlay {
                if animate && !reduceMotion && !reduceTransparency {
                    label.foregroundStyle(NativeTokens.ink)
                        .mask {
                            GeometryReader { area in
                                LinearGradient(colors: [.clear, .primary, .clear],
                                               startPoint: .leading, endPoint: .trailing)
                                    .offset(x: area.size.width * (sweep ? 1 : -1))
                            }
                        }
                        .accessibilityHidden(true)
                        .onAppear {
                            withAnimation(.easeInOut(duration: 2.4).repeatForever(autoreverses: false)) { sweep = true }
                        }
                        .onDisappear { sweep = false }
                }
            }
    }
}

/// The whole card navigates. Only the task screen can approve, answer or complete work.
public struct HomeDecisionLabel: View {
    private let title: String
    private let decision: String?
    private let evidence: String?
    private let action: String
    private let metadata: WorkMetadata
    private let tone: WorkTone
    private let ink: Color
    private let muted: Color
    private let paper: Color
    private let onInk: Color
    @Environment(\.dynamicTypeSize) private var typeSize

    public init(title: String, decision: String?, evidence: String?, action: String,
                metadata: WorkMetadata, tone: WorkTone,
                ink: Color = NativeTokens.ink, muted: Color = NativeTokens.muted,
                paper: Color = NativeTokens.paper, onInk: Color = NativeTokens.onSignal) {
        self.title = title
        self.decision = decision
        self.evidence = evidence
        self.action = action
        self.metadata = metadata
        self.tone = tone
        self.ink = ink
        self.muted = muted
        self.paper = paper
        self.onInk = onInk
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                WorkStatusSymbol(tone)
                metadata.foregroundStyle(muted)
            }
            Text(verbatim: title).font(.title3.weight(.semibold))
                .lineLimit(typeSize.isAccessibilitySize ? nil : 2)
            if let decision, !decision.isEmpty, decision != title {
                Text(verbatim: decision).font(.callout)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 3)
                    .foregroundStyle(muted)
            }
            Spacer(minLength: 0)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    fact.fixedSize()
                    Spacer(minLength: 0)
                    callToAction.fixedSize()
                }
                VStack(alignment: .leading, spacing: 10) {
                    fact
                    callToAction
                }
            }
        }
        .foregroundStyle(ink)
        .multilineTextAlignment(.leading)
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(paper, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.card))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var fact: some View {
        if let evidence, !evidence.isEmpty, decision != evidence, evidence != title {
            Text(verbatim: evidence).font(.footnote.weight(.medium))
                .lineLimit(typeSize.isAccessibilitySize ? nil : 3)
                .foregroundStyle(tone == .failed ? NativeTokens.danger : muted)
        }
    }

    private var callToAction: some View {
        HStack(spacing: 6) {
            Text(action)
            Image(systemName: "arrow.right").accessibilityHidden(true)
        }
        .font(.subheadline.weight(.semibold))
        .padding(.horizontal, 13)
        #if os(iOS)
        .frame(minHeight: 44)
        #else
        .frame(minHeight: 32)
        #endif
        .foregroundStyle(onInk)
        .background(ink, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.md))
    }
}

public extension View {
    @ViewBuilder func homeGlass() -> some View {
        let shape = RoundedRectangle(cornerRadius: NativeTokens.Radius.sheet, style: .continuous)
        if #available(iOS 26, macOS 26, *) {
            glassEffect(.regular, in: shape)
        } else {
            background(.regularMaterial, in: shape)
                .overlay(shape.strokeBorder(NativeTokens.inputLine))
        }
    }

    @ViewBuilder func homeIconButton() -> some View {
        if #available(iOS 26, macOS 26, *) {
            buttonStyle(.glass).buttonBorderShape(.circle)
        } else {
            buttonStyle(.plain).background(.regularMaterial, in: Circle())
        }
    }
}

/// The rail follows the height of each step even when its description wraps.
public struct TimelineStep<Content: View>: View {
    private let tone: WorkTone
    private let last: Bool
    private let content: Content

    public init(_ tone: WorkTone, last: Bool, @ViewBuilder content: () -> Content) {
        self.tone = tone
        self.last = last
        self.content = content()
    }

    public var body: some View {
        HStack(alignment: .top, spacing: 12) {
            WorkStatusSymbol(tone).frame(height: 22)
            content.frame(maxWidth: .infinity, minHeight: 22, alignment: .leading)
        }
        .padding(.bottom, last ? 0 : 16)
        .background(alignment: .topLeading) {
            if !last {
                Rectangle().fill(NativeTokens.inputLine).frame(width: 1)
                    .padding(.top, 24).padding(.leading, 7.5)
            }
        }
    }
}
