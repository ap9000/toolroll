import ImageIO
import SwiftUI
import ToolrollShared

public struct WorkMetadata: View {
    private let changes: HomeChanges?
    private let context: String
    private let monochrome: Bool
    #if os(macOS)
    @Environment(\.toolrollThemedSurfaces) private var themed
    @Environment(\.toolrollSecondary) private var secondary
    #endif

    private func countColor(_ color: Color) -> Color {
        #if os(macOS)
        if themed { return secondary }
        #endif
        return monochrome ? DesignTokens.textPrimary : color
    }

    public init(_ changes: HomeChanges?, project: String?, age: String?, pr: Int? = nil, monochrome: Bool = false) {
        self.monochrome = monochrome
        self.changes = changes
        context = [project, pr.map { "PR #\($0)" }, age?.replacingOccurrences(of: " ago", with: "")]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    var isEmpty: Bool { changes == nil && context.isEmpty }

    public var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            if let changes {
                Text("+\(changes.added)").foregroundStyle(countColor(DesignTokens.diffAdded))
                    .accessibilityLabel("\(changes.added) additions")
                Text("−\(changes.removed)").foregroundStyle(countColor(DesignTokens.diffRemoved))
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

public struct WorkingLabel: View {
    private let animate: Bool

    public init(animate: Bool = true) { self.animate = animate }

    public var body: some View {
        HStack(spacing: 4) {
            WorkStatusSymbol(.live, animate: animate)
            Text(Vocabulary.Groups.working).font(.footnote).foregroundStyle(DesignTokens.textSecondary)
        }
    }
}

/// Downsample the saved screenshot once, only for the visible result.
public struct HomeFigure: Sendable {
    let image: CGImage
    let caption: String

    public init?(data: Data, caption: String) {
        self.init(data: data, caption: caption, cacheImmediately: false)
    }

    private init?(data: Data, caption: String, cacheImmediately: Bool) {
        var options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 1080
        ]
        if cacheImmediately {
            options[kCGImageSourceShouldCacheImmediately] = true
        }
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        self.image = image
        self.caption = caption
    }

    public static func decode(data: Data, caption: String) async -> HomeFigure? {
        guard !Task.isCancelled else { return nil }
        let figure = HomeFigure(data: data, caption: caption, cacheImmediately: true)
        return Task.isCancelled ? nil : figure
    }
}

/// The saved screenshot stays small here, in space reserved for it. Tapping the row shows it in full.
public struct ResultEvidenceToggle: View {
    @Binding private var open: Bool
    private let figure: HomeFigure?

    public init(_ open: Binding<Bool>, figure: HomeFigure? = nil) {
        _open = open
        self.figure = figure
    }

    public var body: some View {
        Button { open.toggle() } label: {
            HStack(spacing: DesignTokens.spaceSm) {
                Text("Checks and screenshots").font(DesignTokens.typeCallout.weight(.semibold))
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let figure, !open {
                    Image(decorative: figure.image, scale: 1).resizable().scaledToFit()
                        .frame(maxWidth: homeTarget * 2, maxHeight: homeTarget - DesignTokens.spaceXs)
                        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusSm))
                }
                Image(systemName: open ? "chevron.down" : "chevron.right").font(.footnote)
                    .foregroundStyle(.secondary).accessibilityHidden(true)
            }
            .frame(minHeight: homeTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Checks and screenshots")
        .accessibilityValue(open ? "Expanded" : "Collapsed")
    }
}

/// A navigation label only. The task screen owns review, answers and approvals.
public struct HomeDecisionLabel: View {
    @Environment(\.toolrollThemeColors) private var themeColors
    private let title: String
    private let decision: HomeDecision
    private let compactPlan: Bool
    private let ready: Bool
    private let action: String?
    private let lead: Bool
    private let metadata: WorkMetadata
    private let tone: WorkTone
    private let ink: Color
    private let muted: Color
    private let paper: Color?
    @Environment(\.self) private var env

    public init(title: String, decision: HomeDecision, action: String?, lead: Bool = true, metadata: WorkMetadata, tone: WorkTone,
                ready: Bool = false, compactPlan: Bool = false,
                ink: Color = DesignTokens.textPrimary, muted: Color = DesignTokens.textSecondary,
                paper: Color? = nil) {
        self.title = title
        self.decision = decision
        self.compactPlan = compactPlan && !decision.facts.contains { $0.level == .warning || $0.level == .failed }
        self.ready = ready
        self.action = action
        self.lead = lead
        self.metadata = metadata
        self.tone = tone
        self.ink = ink
        self.muted = muted
        self.paper = paper
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: lead ? DesignTokens.spaceSm : DesignTokens.spaceXs) {
            HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceSm) {
                StatusGlyph(tone == .needs && ready ? .done : tone)
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + DesignTokens.spaceXs }
                Text(verbatim: tone == .failed ? "Failed · " + title : title)
                    .font(lead ? DesignTokens.typeTitle2 : DesignTokens.typeHeadline)
                    .accessibilityAddTraits(.isHeader)
            }
            if !compactPlan, let answer = decision.summary, answer != title {
                Text(verbatim: answer).font(.callout).lineLimit(ready ? 2 : nil)
            }
            if !compactPlan {
                if !decision.facts.isEmpty { factStrip }
                else if !metadata.isEmpty { metadata.font(DesignTokens.typeFootnote).foregroundStyle(muted) }
            }
            ForEach(decision.failedChecks, id: \.self) { check in
                Text(verbatim: check).font(.footnote).foregroundStyle(DesignTokens.statusFailed)
            }
            if let action {
                let theme = themeColors.buttons
                let pair = theme.pair(lead ? .primary : .secondary, accent: env.toolrollButtonAccent, cell: themeColors.surfaceCell, in: env)
                let label = Text(action)
                    .font(.subheadline.weight(.semibold))
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 16)
                    #if os(iOS)
                    .frame(maxWidth: .infinity, minHeight: 44)
                    #else
                    .frame(minHeight: lead ? 32 : 26)
                    #endif
                    .foregroundStyle(pair.text)
                if #available(iOS 26, macOS 26, *), theme.style == .glass, !env.accessibilityReduceTransparency {
                    label.glassEffect(.regular.tint(pair.fill), in: theme.outline)
                } else {
                    label.background(pair.fill, in: theme.outline)
                }
            }
        }
        .foregroundStyle(ink)
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, DesignTokens.spaceLg)
        .padding(.top, lead ? DesignTokens.spaceLg : DesignTokens.spaceMd)
        .padding(.bottom, compactPlan ? DesignTokens.spaceXs : lead ? DesignTokens.spaceLg : DesignTokens.spaceMd)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(paper ?? themeColors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSheet))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var factStrip: some View {
        ViewThatFits(in: .horizontal) {
            HStack {
                HStack(spacing: 12) { marks }.fixedSize(horizontal: true, vertical: false)
                Spacer(minLength: 8)
                metadata.fixedSize(horizontal: true, vertical: false)
            }
            VStack(alignment: .leading, spacing: 6) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 12) { marks }.fixedSize(horizontal: true, vertical: false)
                    VStack(alignment: .leading, spacing: 6) { marks }
                }
                if !metadata.isEmpty { metadata }
            }
        }
        .font(.footnote)
        .foregroundStyle(muted)
    }

    private var marks: some View {
        Self.markItems(decision.facts, muted: muted)
    }

    nonisolated private static func markItems(_ facts: [HomeDecision.Fact], muted: Color) -> some View {
        ForEach(facts, id: \.label) { fact in
            HomeFactRow(fact: fact, muted: muted)
        }
    }
}

private struct HomeFactRow: View {
    let fact: HomeDecision.Fact
    let muted: Color

    nonisolated init(fact: HomeDecision.Fact, muted: Color) {
        self.fact = fact
        self.muted = muted
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 5) {
            switch fact.level {
            case .failed: Image(systemName: Vocabulary.Marks.failed.sf).foregroundStyle(DesignTokens.statusFailed).accessibilityHidden(true)
            case .warning: Image(systemName: "exclamationmark.triangle").foregroundStyle(DesignTokens.statusNeeds).accessibilityHidden(true)
            case .waiting: WorkStatusSymbol(.neutral)
            case .passed: Image(systemName: Vocabulary.Marks.passed.sf).foregroundStyle(DesignTokens.statusDone).accessibilityHidden(true)
            }
            Text(verbatim: fact.label)
                .foregroundStyle(fact.level == .failed ? DesignTokens.statusFailed : muted)
        }
    }
}

private struct HomeGlass: ViewModifier {
    @Environment(\.toolrollInterface) var style
    @Environment(\.accessibilityReduceTransparency) var reduced
    @Environment(\.toolrollThemeColors) var themeColors

    @ViewBuilder func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: DesignTokens.radiusSheet, style: .continuous)
        if reduced || style == .classic {
            content.background(themeColors.surfaceCell, in: shape)
        } else if #available(iOS 26, macOS 26, *) {
            content.glassEffect(.regular, in: shape)
        } else {
            content.background(.regularMaterial, in: shape)
        }
    }
}

public extension View {
    func homeGlass() -> some View { modifier(HomeGlass()) }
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
            WorkStatusSymbol(tone).frame(width: 16, height: 22)
            content.frame(maxWidth: .infinity, minHeight: 22, alignment: .leading)
        }
        .padding(.bottom, last ? 0 : 16)
        .background(alignment: .topLeading) {
            if !last {
                Rectangle().fill(DesignTokens.separator).frame(width: 1)
                    .padding(.top, 24).padding(.leading, 7.5)
            }
        }
    }
}
