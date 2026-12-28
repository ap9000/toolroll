import SwiftUI
import ToolrollShared

public extension EnvironmentValues {
    var liveShelfClock: @Sendable () -> Date {
        get { self[ShelfClock.self] }
        set { self[ShelfClock.self] = newValue }
    }

    var liveShelfHeight: CGFloat {
        get { self[ShelfHeight.self] }
        set { self[ShelfHeight.self] = newValue }
    }
}

private enum ShelfClock: EnvironmentKey {
    static let defaultValue: @Sendable () -> Date = { .now }
}

private enum ShelfHeight: EnvironmentKey {
    static let defaultValue: CGFloat = 240
}

private struct ShelfBounds: ViewModifier {
    @State private var height: CGFloat = 0

    func body(content: Content) -> some View {
        content.environment(\.liveShelfHeight, max(44, height * 0.45))
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
    }
}

public extension View {
    func liveShelfBounds() -> some View { modifier(ShelfBounds()) }
}

private struct ShelfSurface: ViewModifier {
    let expanded: Bool
    @Environment(\.toolrollInterface) private var style
    @Environment(\.accessibilityReduceTransparency) private var opaque

    @ViewBuilder func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: expanded ? DesignTokens.spaceXl : DesignTokens.radiusComposer,
                                     style: .continuous)
        if opaque || style == .classic {
            content.background(DesignTokens.surfaceRaised, in: shape).background(DesignTokens.surfaceCell, in: shape)
        } else if #available(iOS 26, macOS 26, *) {
            content.glassEffect(.regular, in: shape)
        } else {
            content.background(DesignTokens.surfaceFloat, in: shape)
        }
    }
}

public struct LiveShelfView: View {
    private let model: LiveShelfModel
    @Binding private var selection: LiveShelfModel.Selection
    private let compact: Bool
    private let open: (LiveShelfModel.Thread) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.liveShelfHeight) private var limit
    @Environment(\.liveShelfClock) private var clock
    @Environment(\.self) private var environment
    @State private var measured: CGFloat = 0
    @State private var headerHeight: CGFloat = 0

    public init(_ model: LiveShelfModel, selection: Binding<LiveShelfModel.Selection>,
                compact: Bool = false, open: @escaping (LiveShelfModel.Thread) -> Void) {
        self.model = model
        _selection = selection
        self.compact = compact
        self.open = open
    }

    #if os(iOS)
    private let target = DesignTokens.targetTouch
    private let rowHeight: CGFloat = 62
    #else
    private let target: CGFloat = 40
    private let rowHeight: CGFloat = 60
    #endif

    private var primary: Color { Color(DesignTokens.textPrimary.resolve(in: environment)) }
    private var tertiary: Color { Color(DesignTokens.textTertiary.resolve(in: environment)) }
    private var muted: Color {
        var ink = DesignTokens.textSecondary.resolve(in: environment)
        ink.opacity = max(ink.opacity, 0.72)
        return Color(ink)
    }
    private var large: Bool { typeSize.isAccessibilitySize }
    private var expanded: Bool { selection.expanded && !compact }
    private var scrollingHeader: Bool { large && expanded && headerHeight > limit - 2 * target }
    private var sizedHeader: some View {
        header.fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { headerHeight = $0 }
    }
    private var project: LiveShelfModel.Project? {
        expanded ? model.projects.first { $0.id == selection.project } : nil
    }
    private var lane: LiveShelfModel.Lane? { project?.lane(selection.lane) }
    private var fade: AnyTransition {
        reduced ? .opacity.animation(.easeOut(duration: DesignTokens.motionFast)) : .opacity
    }

    public var body: some View {
        Group {
            if !model.projects.isEmpty {
                VStack(spacing: 0) {
                    if !scrollingHeader { sizedHeader }
                    if expanded {
                        contents.transition(fade)
                    }
                }
                .font(.subheadline)
                .foregroundStyle(muted)
                .buttonStyle(.plain)
                .multilineTextAlignment(.leading)
                .lineLimit(large ? nil : 1)
                .truncationMode(.tail)
                .modifier(ShelfSurface(expanded: expanded))
                .shadow(color: DesignTokens.separator.opacity(0.25), radius: 10, y: 4)
                .animation(reduced ? nil : .smooth(duration: DesignTokens.motionPage), value: measured)
                .animation(reduced ? nil : .smooth(duration: DesignTokens.motionPage), value: selection)
                .padding(.bottom, 2)
                #if os(iOS)
                .sensoryFeedback(.selection, trigger: selection.expanded)
                #endif
            }
        }
        .onChange(of: model, initial: true) { _, current in selection.reconcile(current) }
    }

    private var contents: some View {
        let pinnedTabs = !large && (project?.lanes.count ?? 0) > 1 && limit > target * 3
        return VStack(spacing: 0) {
            if !scrollingHeader { Divider() }
            if pinnedTabs, let project, let lane { tabs(project, lane) }
            rows(pinnedTabs: pinnedTabs)
        }
    }

    private func rows(pinnedTabs: Bool) -> some View {
        let reserved = (scrollingHeader ? 0 : headerHeight) + (pinnedTabs ? target : 0)
        return ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 0) {
                    if scrollingHeader { sizedHeader; Divider() }
                    if let project, let lane {
                        if !pinnedTabs && project.lanes.count > 1 { tabs(project, lane) }
                        steps(lane)
                    } else {
                        ForEach(model.projects) { group in
                            projectRow(group)
                            if group.id != model.projects.last?.id { Divider().padding(.horizontal, 8) }
                        }
                    }
                }
                .padding(.bottom, 6)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { measured = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(max(target, limit - reserved), measured > 0 ? measured : target))
            .onChange(of: measured, initial: true) { _, _ in
                if let index = lane?.activeIndex { proxy.scrollTo(index, anchor: .center) }
            }
        }
        .id(lane?.id)
        .transition(fade)
    }

    private var header: some View {
        Group {
            if let project {
                HStack(spacing: 0) {
                    Button { selection.back() } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "chevron.left").font(DesignTokens.typeFootnote)
                            let layout = large ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 16))
                            layout {
                                Text(verbatim: project.name).fontWeight(.medium).foregroundStyle(primary)
                                if let progress = lane?.progress {
                                    Text(verbatim: progress).font(DesignTokens.typeFootnote).monospacedDigit().layoutPriority(1)
                                }
                            }
                        }
                        .padding(.leading, 14)
                        .frame(maxWidth: .infinity, minHeight: target, alignment: .leading).contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("shelf.back")
                    .accessibilityLabel(Text("Back to projects, \(project.name)"))
                    .accessibilityValue(Text(verbatim: lane?.progress ?? ""))
                    .accessibilityHint("Show all projects")
                    #if os(macOS)
                    .keyboardShortcut(.cancelAction)
                    #endif
                    Button { selection = .init() } label: {
                        chevron.frame(width: target, height: target).contentShape(Rectangle())
                    }
                    .accessibilityLabel("Fold shelf")
                    .accessibilityIdentifier("shelf.fold")
                }
                .transition(fade)
            } else {
                summary.transition(fade)
            }
        }
        .contentShape(Rectangle())
        .simultaneousGesture(DragGesture(minimumDistance: 16).onEnded { drag in
            let dy = drag.translation.height
            guard !compact, abs(dy) > abs(drag.translation.width) else { return }
            if dy > 0 { selection = .init() } else { selection.expanded = true }
        })
    }

    private var chevron: some View {
        Image(systemName: "chevron.up").font(DesignTokens.typeFootnote)
            .foregroundStyle(tertiary).rotationEffect(.degrees(expanded ? 180 : 0))
    }

    private var summary: some View {
        Button {
            if !compact { selection.expanded.toggle() }
        } label: {
            HStack(spacing: 10) {
                let still = reduced || !model.hasLive
                TimelineView(.animation(minimumInterval: 1 / 30, paused: still)) { tick in
                    let phase = tick.date.timeIntervalSinceReferenceDate * .pi / DesignTokens.motionWorking
                    mark("circle.inset.filled").opacity(still ? 1 : 0.84 + 0.16 * cos(phase))
                }
                .frame(width: 16, height: 16)
                Text(verbatim: model.summary).monospacedDigit()
                if model.needsYou { Circle().fill(tertiary).frame(width: 5, height: 5) }
                Spacer(minLength: 0)
                chevron
            }
            .padding(.horizontal, 14).frame(minHeight: target).contentShape(Rectangle())
        }
        .accessibilityIdentifier("shelf.summary")
        .accessibilityLabel(Text(verbatim: model.spokenSummary))
        .accessibilityHint(compact ? "Dismiss the keyboard to show projects" : expanded ? "Hide projects" : "Show projects")
        #if os(macOS)
        .keyboardShortcut(expanded ? .cancelAction : nil)
        #endif
    }

    private func projectRow(_ group: LiveShelfModel.Project) -> some View {
        Button {
            selection.project = group.id
            selection.lane = group.lanes.first?.id
        } label: {
            HStack(spacing: 10) {
                let layout = large ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                    : AnyLayout(HStackLayout(spacing: 12))
                layout {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: group.name).fontWeight(.medium).foregroundStyle(primary)
                        Text(verbatim: group.detail).font(DesignTokens.typeFootnote)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    Text(verbatim: group.count).font(DesignTokens.typeFootnote).monospacedDigit().layoutPriority(1)
                }
                Image(systemName: "chevron.right").font(DesignTokens.typeCaption).foregroundStyle(tertiary)
            }
            .padding(.horizontal, 14).padding(.vertical, 8)
            .frame(minHeight: rowHeight).contentShape(Rectangle())
        }
        .accessibilityIdentifier("shelf.project.\(group.id)")
        .accessibilityLabel(Text(verbatim: "\(group.name), \(group.detail), \(group.count)"))
    }

    private func tabs(_ group: LiveShelfModel.Project, _ lane: LiveShelfModel.Lane) -> some View {
        ScrollView(.horizontal) {
            HStack(spacing: 16) {
                ForEach(group.lanes) { item in
                    let selected = item.id == lane.id
                    Button {
                        if selected { open(item.thread) } else { selection.lane = item.id }
                    } label: {
                        Text(verbatim: item.title).font(DesignTokens.typeFootnote.weight(selected ? .medium : .regular))
                            .foregroundStyle(selected ? primary : muted)
                            .frame(minWidth: target, minHeight: target).contentShape(Rectangle())
                    }
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityHint(selected ? "Open thread" : "Show steps")
                    .accessibilityIdentifier("shelf.lane.\(item.id)")
                }
            }
            .padding(.horizontal, 14)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
    }

    private func mark(_ symbol: String) -> some View {
        let active = symbol == "circle.inset.filled"
        return Image(systemName: active ? "circle" : symbol).resizable().scaledToFit()
            .frame(width: 16, height: 16)
            .overlay { if active { Image(systemName: "circle.fill").resizable().frame(width: 7, height: 7) } }
            .accessibilityHidden(true)
    }

    private func steps(_ lane: LiveShelfModel.Lane) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if lane.steps.isEmpty {
                Text(verbatim: lane.activity).frame(maxWidth: .infinity, minHeight: target, alignment: .leading)
            }
            ForEach(lane.steps.indices, id: \.self) { index in
                let step = lane.steps[index]
                let active = index == lane.activeIndex
                let done = step.status == "done"
                HStack(spacing: 10) {
                    mark(done ? "checkmark.circle" : active ? "circle.inset.filled" : "circle")
                    Text(verbatim: step.text).fontWeight(active ? .medium : .regular)
                        .foregroundStyle(active ? primary : muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if active && lane.runningSince != nil {
                        TimelineView(.periodic(from: clock(), by: 1)) { _ in
                            if let elapsed = lane.elapsed(at: clock()) {
                                Text(verbatim: elapsed).font(DesignTokens.typeFootnote).monospacedDigit()
                                    .accessibilityLabel("Run time \(elapsed)")
                            }
                        }.layoutPriority(1)
                    }
                }
                .padding(.vertical, 4).frame(minHeight: 32)
                .accessibilityElement(children: .combine)
                .accessibilityValue(done ? "Done" : active ? "Current" : "To do")
                .id(index)
            }
        }
        .padding(.horizontal, 14)
        .frame(minHeight: target).contentShape(Rectangle())
        .onTapGesture { open(lane.thread) }
        #if os(macOS)
        .focusable()
        .onKeyPress(.return) { open(lane.thread); return .handled }
        #endif
        .accessibilityElement(children: .contain)
        .accessibilityAction(named: Text("Open \(lane.title)")) { open(lane.thread) }
    }
}
