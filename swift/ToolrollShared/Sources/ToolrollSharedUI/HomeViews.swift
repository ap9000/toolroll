import ImageIO
import SwiftUI
import ToolrollShared

public struct WorkMetadata: View {
    private let changes: HomeChanges?
    private let context: String
    private let monochrome: Bool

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
                Text("+\(changes.added)").foregroundStyle(monochrome ? NativeTokens.ink : NativeTokens.success)
                    .accessibilityLabel("\(changes.added) additions")
                Text("−\(changes.removed)").foregroundStyle(monochrome ? NativeTokens.ink : NativeTokens.danger)
                    .accessibilityLabel("\(changes.removed) deletions")
                if !context.isEmpty { Text("·").accessibilityHidden(true) }
            }
            if !context.isEmpty {
                Text(verbatim: context).lineLimit(1).truncationMode(.middle).layoutPriority(-1)
            }
        }
        .font(.footnote.monospaced())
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
            Text("Working").font(.footnote).foregroundStyle(NativeTokens.muted)
        }
    }
}

/// Downsample the saved screenshot once, only for the visible result.
public struct HomeFigure {
    let image: CGImage
    let caption: String

    public init?(data: Data, caption: String) {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 1080
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        self.image = image
        self.caption = caption
    }
}

/// A navigation label only. The task screen owns review, answers and approvals.
public struct HomeDecisionLabel: View {
    private let title: String
    private let decision: HomeDecision
    private let figure: HomeFigure?
    private let action: String?
    private let metadata: WorkMetadata
    private let tone: WorkTone
    private let ink: Color
    private let muted: Color
    private let paper: Color
    private let onInk: Color

    public init(title: String, decision: HomeDecision, action: String?, metadata: WorkMetadata, tone: WorkTone,
                figure: HomeFigure? = nil,
                ink: Color = NativeTokens.ink, muted: Color = NativeTokens.muted,
                paper: Color = NativeTokens.paper, onInk: Color = NativeTokens.onSignal) {
        self.title = title
        self.decision = decision
        self.figure = figure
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
            HStack(spacing: 4) {
                WorkStatusSymbol(tone)
                Text(decision.kind.rawValue).font(.subheadline.weight(.medium)).foregroundStyle(muted)
            }
            Text(verbatim: title).font(.title3.weight(.semibold))
            if let answer = decision.summary, answer != title {
                Text(verbatim: answer).font(.callout)
            }
            if let figure {
                Image(figure.image, scale: 1, label: Text(verbatim: figure.caption))
                    .resizable().scaledToFit()
                    .frame(maxWidth: .infinity, maxHeight: 240)
                    .background(NativeTokens.raised, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.md))
            }
            if !decision.facts.isEmpty || !metadata.isEmpty { factStrip }
            ForEach(decision.failedChecks, id: \.self) { check in
                Text(verbatim: check).font(.footnote).foregroundStyle(NativeTokens.danger)
            }
            if let action {
                Text(action)
                    .font(.subheadline.weight(.semibold))
                    .padding(.horizontal, 16)
                    #if os(iOS)
                    .frame(minHeight: 44)
                    #else
                    .frame(minHeight: 32)
                    #endif
                    .foregroundStyle(onInk)
                    .background(ink, in: Capsule())
            }
        }
        .foregroundStyle(ink)
        .multilineTextAlignment(.leading)
        .fixedSize(horizontal: false, vertical: true)
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(paper, in: RoundedRectangle(cornerRadius: NativeTokens.Radius.sheet))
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

    @ViewBuilder private var marks: some View {
        ForEach(decision.facts, id: \.label) { fact in
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                switch fact.level {
                case .failed: WorkStatusSymbol(.failed)
                case .warning: WorkStatusSymbol(.needs)
                case .waiting: Image(systemName: "circle.fill").font(.system(size: 5)).accessibilityHidden(true)
                case .passed: WorkStatusSymbol(.done)
                }
                Text(verbatim: fact.label)
                    .foregroundStyle(fact.level == .failed ? NativeTokens.danger : muted)
            }
        }
    }
}

public extension View {
    @ViewBuilder func homeGlass() -> some View {
        let shape = RoundedRectangle(cornerRadius: NativeTokens.Radius.sheet, style: .continuous)
        if #available(iOS 26, macOS 26, *) {
            glassEffect(.regular, in: shape)
        } else {
            background(.regularMaterial, in: shape)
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
