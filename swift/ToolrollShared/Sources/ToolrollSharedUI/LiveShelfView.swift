import SwiftUI
import ToolrollShared

public extension EnvironmentValues {
    var liveShelfClock: @Sendable () -> Date {
        get { suppliedShelfClock ?? { .now } }
        set { self[ShelfClock.self] = newValue }
    }

    fileprivate var suppliedShelfClock: (@Sendable () -> Date)? { self[ShelfClock.self] }

    var liveShelfHeight: CGFloat {
        get { self[ShelfHeight.self] }
        set { self[ShelfHeight.self] = newValue }
    }
}

private enum ShelfClock: EnvironmentKey {
    static let defaultValue: (@Sendable () -> Date)? = nil
}

private enum ShelfHeight: EnvironmentKey {
    static let defaultValue: CGFloat = 240
}

public extension View {
    // SwiftUI may measure on its drawing thread, where a closure bound to the main actor stops the app.
    nonisolated func liveShelfBounds() -> some View {
        GeometryReader { pane in
            self.environment(\.liveShelfHeight, max(44, (pane.size.height * 0.45).rounded()))
                .frame(width: pane.size.width, height: pane.size.height)
        }
    }
}

// A periodic TimelineView inside a lazy row can keep AppKit scheduling layouts during sheet presentation.
public struct LiveShelfTime<Content: View>: View {
    @Environment(\.suppliedShelfClock) private var clock
    @State private var tick: Date?
    private let until: Date?
    private let content: (Date) -> Content

    public init(until: Date? = nil, @ViewBuilder content: @escaping (Date) -> Content) {
        self.until = until
        self.content = content
    }

    public var body: some View {
        if let clock {
            content(clock())
        } else {
            content(tick ?? .now).task(id: until) {
                await runClock()
            }
        }
    }

    private func runClock() async {
        while !Task.isCancelled {
            let now = Date.now
            tick = now
            let remaining = until?.timeIntervalSince(now) ?? 1
            guard remaining > 0 else { return }
            do { try await Task.sleep(for: .seconds(min(1, remaining))) }
            catch { return }
        }
    }
}

// Task pages and the Mac's direct chat open at the top. Only resize them from the end if the user
// had already scrolled down to the bottom of overflowing content.
public struct ShelfThreadScroll<Content: View>: View {
    private let proxy: ScrollViewProxy
    private let content: Content
    @Namespace private var end
    @State private var moving = false
    @Environment(\.toolrollScrolling) private var scrolling
    private final class History {
        var previous: ShelfScrollViewport?
    }
    @State private var history = History()

    public init(_ proxy: ScrollViewProxy, @ViewBuilder content: () -> Content) {
        self.proxy = proxy
        self.content = content()
    }

    public var body: some View {
        if #available(iOS 18, macOS 15, *) {
            ScrollView { content.id(end) }
                .trackScrollMotion($moving)
                .environment(\.toolrollScrolling, scrolling || moving)
                .onScrollGeometryChange(for: ShelfScrollViewport.self) { geometry in
                    let height = Double(geometry.containerSize.height)
                    let offset = Double(geometry.contentOffset.y + geometry.contentInsets.top)
                    let contentHeight = Double(geometry.contentSize.height)
                    return ShelfScrollViewport(offsetY: offset, contentHeight: contentHeight, viewportHeight: height)
                } action: { old, new in resize(from: old, to: new) }
        } else {
            ScrollView {
                content.id(end)
                    .onGeometryChange(for: ShelfScrollViewport?.self) { geometry in
                        guard let bounds = geometry.bounds(of: .scrollView) else { return nil }
                        return ShelfScrollViewport(
                            offsetY: Double(bounds.minY),
                            contentHeight: Double(geometry.size.height),
                            viewportHeight: Double(bounds.height)
                        )
                    } action: { next in
                        let previous = history.previous
                        history.previous = next
                        if let previous, let next { resize(from: previous, to: next) }
                    }
            }
        }
    }

    private func resize(from old: ShelfScrollViewport, to new: ShelfScrollViewport) {
        guard ShelfScrollResizePolicy.shouldKeepBottom(from: old, to: new, scrolling: moving || scrolling) else { return }
        // A second scroll animation would trail the moving edge of the drawer.
        var transaction = Transaction(animation: nil)
        transaction.disablesAnimations = true
        withTransaction(transaction) { proxy.scrollTo(end, anchor: .bottom) }
    }
}

private struct ShelfSurface: ViewModifier {
    let expanded: Bool
    let helpers: Bool
    @Environment(\.toolrollInterface) private var style
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceTransparency) private var opaque

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: helpers ? DesignTokens.Radius.shelf : expanded ? DesignTokens.spaceXl : DesignTokens.radiusComposer,
                                     style: .continuous)
        let solid = opaque || style == .classic
        content
            .clipShape(shape)
            .background {
                ZStack {
                    if solid {
                        shape.fill(colors.surfaceCell)
                        shape.fill(colors.composerFill(scheme))
                    } else if #available(iOS 26, macOS 26, *) {
                        Color.clear
                            .glassEffect(.regular, in: shape)
                            .opacity(expanded ? 0 : 1)
                        shape.fill(colors.surfaceCell)
                            .overlay { shape.fill(colors.composerFill(scheme)) }
                            .opacity(expanded ? 1 : 0)
                    } else {
                        shape.fill(colors.surfaceCell)
                        shape.fill(colors.composerFill(scheme))
                            .opacity(expanded ? 1 : 0)
                    }
                }
            }
    }
}

private struct ShelfLayout: ViewModifier {
    let expanded: Bool
    let feedback: Bool
    var helpers = false
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.liveShelfHeight) private var limit
    @Environment(\.colorSchemeContrast) private var contrast

    func body(content: Content) -> some View {
        let muted = contrast == .increased ? DesignTokens.textPrimary : DesignTokens.textSecondaryOpaque
        content
            .frame(maxHeight: expanded ? limit : nil)
            .fixedSize(horizontal: false, vertical: true)
            .font(.subheadline)
            .foregroundStyle(muted)
            .buttonStyle(.plain)
            .multilineTextAlignment(.leading)
            .lineLimit(size.isAccessibilitySize ? nil : 1)
            .truncationMode(.tail)
            .modifier(ShelfSurface(expanded: expanded, helpers: helpers))
            .shadow(color: DesignTokens.separator.opacity(0.25), radius: 10, y: 4)
            .padding(.bottom, 2)
            #if os(iOS)
            .sensoryFeedback(.selection, trigger: feedback)
            #endif
    }
}

private extension View {
    func shelfDrag(scrolling: Bool, compact: Bool, set: @escaping (Bool) -> Void) -> some View {
        contentShape(Rectangle())
            .simultaneousGesture(DragGesture(minimumDistance: 16).onEnded { drag in
                let dy = drag.translation.height
                guard !scrolling, !compact, abs(dy) > abs(drag.translation.width) else { return }
                set(dy < 0)
            }, including: scrolling ? .subviews : .all)
    }
}

public struct LiveShelfView: View {
    private let model: LiveShelfModel
    @Binding private var selection: LiveShelfModel.Selection
    private let compact: Bool
    private let open: (LiveShelfModel.Thread) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.scenePhase) private var phase
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.liveShelfHeight) private var limit
    @Environment(\.liveShelfClock) private var clock
    private let dismissInput: () -> Void
    private let handlesEscape: Bool
    private let visible: Bool
    private let resizing: (Bool) -> Void
    @Environment(\.toolrollScrolling) private var scrolling
    @State private var movingRows = false
    @State private var movingTabs = false
    @State private var mounted = false
    @State private var resizeTicket: UUID?

    public init(_ model: LiveShelfModel, selection: Binding<LiveShelfModel.Selection>,
                compact: Bool = false, visible: Bool = true, handlesEscape: Bool = true,
                dismissInput: @escaping () -> Void = {}, resizing: @escaping (Bool) -> Void = { _ in },
                open: @escaping (LiveShelfModel.Thread) -> Void) {
        self.model = model
        _selection = selection
        self.compact = compact
        self.open = open
        self.visible = visible
        self.handlesEscape = handlesEscape
        self.dismissInput = dismissInput
        self.resizing = resizing
    }

    #if os(iOS)
    private let target = DesignTokens.targetTouch
    private let rowHeight: CGFloat = 62
    #else
    private let target: CGFloat = 40
    private let rowHeight: CGFloat = 60
    #endif

    private let primary = DesignTokens.textPrimary
    @Environment(\.colorSchemeContrast) private var contrast
    private var muted: Color { contrast == .increased ? primary : DesignTokens.textSecondaryOpaque }
    private let tertiary = DesignTokens.textTertiary
    private var drawing: Bool { mounted && visible && phase == .active }
    private var still: Bool { reduced || !drawing || scrolling || movingRows || movingTabs }
    private var large: Bool { typeSize.isAccessibilitySize }
    private var expanded: Bool { selection.expanded && !compact }
    private var scrollingHeader: Bool { large && expanded }

    private func change(_ update: (inout LiveShelfModel.Selection) -> Void) {
        var next = selection
        update(&next)
        next.reconcile(model)
        // The conversation needs the same transaction as the inset to keep its native end anchor.
        guard next != selection else { return }
        let ticket = UUID()
        if resizeTicket == nil { resizing(true) }
        resizeTicket = ticket
        withAnimation(still ? nil : .spring(response: DesignTokens.motionPage, dampingFraction: 1.0),
                      completionCriteria: .removed) {
            selection = next
        } completion: {
            if resizeTicket == ticket { endResize() }
        }
    }

    private var project: LiveShelfModel.Project? {
        expanded ? model.projects.first { $0.id == selection.project } : nil
    }
    private var lane: LiveShelfModel.Lane? { project?.lane(selection.lane) }
    private var fade: AnyTransition {
        still ? .identity : .opacity
    }

    public var body: some View {
        Group {
            if !model.projects.isEmpty {
                VStack(spacing: 0) {
                    if !scrollingHeader { header.fixedSize(horizontal: false, vertical: true) }
                    if expanded {
                        contents.transition(fade)
                    }
                }
                .modifier(ShelfLayout(expanded: expanded, feedback: selection.expanded))
            }
        }
        .onAppear { mounted = true }
        .onDisappear { mounted = false; endResize() }
        .onChange(of: drawing && !model.projects.isEmpty) { _, active in
            if !active { endResize() }
        }
        .onChange(of: model, initial: true) { _, current in selection.reconcile(current) }
    }

    private func endResize() {
        guard resizeTicket != nil else { return }
        resizeTicket = nil
        resizing(false)
    }

    private var contents: some View {
        let pinnedTabs = !large && project != nil && limit > target * 3
        return VStack(spacing: 0) {
            if !scrollingHeader { Divider() }
            if pinnedTabs, let project, let lane { tabs(project, lane).fixedSize(horizontal: false, vertical: true) }
            rows(pinnedTabs: pinnedTabs)
        }
    }

    private enum RowAnchor: Hashable { case top }

    private func rows(pinnedTabs: Bool) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 0) {
                    if scrollingHeader { header; Divider() }
                    if let project, let lane {
                        if !pinnedTabs { tabs(project, lane) }
                        steps(lane).id(lane.id)
                    } else {
                        let groups = selection.projects(in: model)
                        ForEach(groups) { group in
                            projectRow(group)
                            if group.id != groups.last?.id { Divider().padding(.horizontal, 8) }
                        }
                    }
                }
                .padding(.bottom, 6)
                .id(RowAnchor.top)
            }
            .scrollBounceBehavior(.basedOnSize)
            .trackScrollMotion($movingRows)
            .onChange(of: lane?.id, initial: true) { old, next in
                var transaction = Transaction(animation: nil)
                transaction.disablesAnimations = true
                withTransaction(transaction) {
                    if !scrollingHeader, let index = lane?.activeIndex {
                        proxy.scrollTo(index, anchor: .center)
                    } else if old != next {
                        proxy.scrollTo(RowAnchor.top, anchor: .top)
                    }
                }
            }
        }
        .transition(fade)
    }

    private var header: some View {
        ZStack {
            if let project {
                HStack(spacing: 0) {
                    Button { change { $0.back() } } label: {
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
                    .keyboardShortcut(handlesEscape ? .cancelAction : nil)
                    #endif
                    Button { change { $0 = .init(expanded: false) } } label: {
                        Color.clear.frame(width: target, height: target).contentShape(Rectangle())
                    }
                    .accessibilityLabel("Fold shelf")
                    .accessibilityIdentifier("shelf.fold")
                }
                .transition(fade)
            } else {
                summary.transition(fade)
            }
        }
        .overlay(alignment: .trailing) {
            chevron.frame(width: target, height: target)
                .allowsHitTesting(false).accessibilityHidden(true)
        }
        .shelfDrag(scrolling: scrollingHeader, compact: compact) { up in
            change { if up { $0.expanded = true } else { $0 = .init(expanded: false) } }
        }
    }

    private var chevron: some View {
        Image(systemName: expanded ? "chevron.down" : "chevron.up")
            .font(DesignTokens.typeFootnote).foregroundStyle(tertiary)
            .contentTransition(still ? .identity : .opacity)
    }

    private var summary: some View {
        Button {
            if compact { dismissInput() } else { change { $0.expanded.toggle() } }
        } label: {
            HStack(spacing: 10) {
                if model.hasLive && !still {
                    mark("circle.inset.filled")
                        .phaseAnimator([false, true]) { ring, dim in ring.opacity(dim ? 0.68 : 1) }
                            animation: { _ in .easeInOut(duration: DesignTokens.motionWorking) }
                } else {
                    mark("circle.inset.filled")
                }
                Text(verbatim: model.summary).monospacedDigit()
                if model.needsYou { Circle().fill(tertiary).frame(width: 5, height: 5) }
                Spacer(minLength: 0)
                chevron.hidden()
            }
            .padding(.horizontal, 14).frame(minHeight: target).contentShape(Rectangle())
        }
        .accessibilityIdentifier("shelf.summary")
        .accessibilityLabel(Text(verbatim: model.spokenSummary))
        .accessibilityHint(compact ? "Dismiss the keyboard to show projects" : expanded ? "Hide projects" : "Show projects")
        #if os(macOS)
        .keyboardShortcut(handlesEscape && expanded ? .cancelAction : nil)
        #endif
    }

    private func projectRow(_ group: LiveShelfModel.Project) -> some View {
        Button {
            change {
                $0.project = group.id
                $0.lane = group.lanes.first?.id
            }
        } label: {
            HStack(spacing: 10) {
                let layout = large ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                    : AnyLayout(HStackLayout(spacing: 12))
                layout {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(verbatim: group.heading).fontWeight(.medium).foregroundStyle(primary)
                        Text(verbatim: group.subheading).font(DesignTokens.typeFootnote)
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
        .accessibilityLabel(Text(verbatim: "\(group.heading), \(group.subheading), \(group.count)"))
    }

    private func tabs(_ group: LiveShelfModel.Project, _ lane: LiveShelfModel.Lane) -> some View {
        ScrollView(.horizontal) {
            HStack(spacing: 16) {
                ForEach(group.lanes) { item in
                    let selected = item.id == lane.id
                    Button {
                        if selected { open(item.thread) } else { change { $0.lane = item.id } }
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
        .trackScrollMotion($movingTabs)
    }

    private func mark(_ symbol: String) -> some View {
        let active = symbol == "circle.inset.filled"
        return Image(systemName: active ? "circle" : symbol).resizable().scaledToFit()
            .frame(width: 16, height: 16)
            .overlay { if active { Image(systemName: "circle.fill").resizable().frame(width: 7, height: 7) } }
            .fontWeight(.light)
            .foregroundStyle(muted)
            .accessibilityHidden(true)
    }

    private func steps(_ lane: LiveShelfModel.Lane) -> some View {
        Button { open(lane.thread) } label: {
            checklist(lane)
        }
        .accessibilityHint("Open \(lane.title)")
        .accessibilityIdentifier("shelf.open.\(lane.id)")
    }

    @ViewBuilder private func time(_ lane: LiveShelfModel.Lane, at date: Date) -> some View {
        if let elapsed = lane.elapsed(at: date) {
            Text(verbatim: elapsed).font(DesignTokens.typeFootnote).monospacedDigit()
                .accessibilityLabel("Step time \(elapsed)")
        }
    }

    private func checklist(_ lane: LiveShelfModel.Lane) -> some View {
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
                        if drawing {
                            LiveShelfTime { time(lane, at: $0) }
                                .layoutPriority(1)
                        } else {
                            time(lane, at: clock())
                        }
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
    }
}

public struct HelperShelfView: View {
    let model: HelperShelf
    @State private var followsEnd = true
    @Binding var selection: HelperShelf.Selection
    let compact: Bool
    let handlesEscape: Bool
    let dismissInput: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.liveShelfHeight) private var limit

    public init(_ model: HelperShelf, selection: Binding<HelperShelf.Selection>, compact: Bool = false,
                handlesEscape: Bool = true, dismissInput: @escaping () -> Void = {}) {
        self.model = model
        _selection = selection
        self.compact = compact
        self.handlesEscape = handlesEscape
        self.dismissInput = dismissInput
    }

    private var expanded: Bool { selection.expanded(compact: compact) }
    private var current: HelperShelf.Helper? {
        guard expanded, case .steps(let id) = selection else { return nil }
        return model.helpers.first { $0.id == id }
    }
    private func change(_ next: HelperShelf.Selection) {
        withAnimation(reduced ? nil : .smooth(duration: DesignTokens.motionPage)) { selection = next }
    }

    public var body: some View {
        content.onChange(of: model.helpers.map(\.id), initial: true) { _, ids in
            if ids.isEmpty { selection = .folded }
            else if case .steps(let id) = selection, !ids.contains(id) { selection = .list }
        }
    }

    @ViewBuilder private var content: some View {
        if !model.helpers.isEmpty {
            let scrolling = expanded && (size.isAccessibilitySize || limit < 100)
            let heading = header(scrolling: scrolling).shelfDrag(scrolling: scrolling, compact: compact) { up in
                if !up || current == nil { change(up ? .list : .folded) }
            }
            VStack(spacing: 0) {
                if !scrolling { heading.fixedSize(horizontal: false, vertical: true) }
                if expanded {
                    if !scrolling { Divider() }
                    ScrollView {
                        VStack(spacing: 0) {
                            if scrolling { heading; Divider() }
                            if let current {
                                steps(current)
                            } else {
                                ForEach(model.helpers) { helper in
                                    row(helper)
                                    if helper.id != model.helpers.last?.id { Divider().padding(.horizontal, 8) }
                                }
                            }
                        }
                        .padding(.bottom, 6)
                        .onGeometryChange(for: Bool.self) { geometry in
                            guard let bounds = geometry.bounds(of: .scrollView) else { return true }
                            return geometry.size.height - bounds.maxY <= 1
                        } action: { atEnd in
                            if current != nil { followsEnd = atEnd }
                        }
                    }
                    .defaultScrollAnchor(current != nil && followsEnd ? .bottom : nil)
                    .scrollBounceBehavior(.basedOnSize)
                    .id(current?.id)
                    .transition(.opacity)
                }
            }
            .modifier(ShelfLayout(expanded: expanded, feedback: selection != .folded, helpers: true))
        }
    }

    private func header(scrolling: Bool) -> some View {
        HStack(spacing: 0) {
            Button {
                if compact { dismissInput() } else { change(current != nil || !expanded ? .list : .folded) }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: current == nil ? "person.2" : "chevron.left")
                        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    Text(verbatim: current?.title ?? model.summary).fontWeight(.medium).monospacedDigit()
                        .foregroundStyle(model.status == .finished ? DesignTokens.textSecondaryOpaque : DesignTokens.textPrimary)
                        .minimumScaleFactor(0.7).layoutPriority(1)
                    if !expanded, let latest = model.latest { Text(verbatim: latest).font(DesignTokens.typeFootnote) }
                    Spacer(minLength: 0)
                    if current == nil { chevron.padding(.trailing, 14) }
                }
                .dynamicTypeSize(...(scrolling && current != nil ? DynamicTypeSize.accessibility5 : .accessibility1))
                .lineLimit(scrolling ? nil : 1).padding(.leading, 14).frame(minHeight: 44).contentShape(Rectangle())
            }
            .accessibilityIdentifier(current == nil ? "helpers.summary" : "helpers.back")
            .accessibilityLabel(Text(verbatim: current.map { "Back to helpers, \($0.title)" } ?? model.summary))
            .accessibilityValue(Text(verbatim: expanded ? "" : model.latest ?? ""))
            .accessibilityHint(compact ? "Dismiss the keyboard" : current != nil ? "Show all helpers" : expanded ? "Hide helpers" : "Show helpers")
            #if os(macOS)
            .keyboardShortcut(expanded && handlesEscape ? .cancelAction : nil)
            #endif
            if current != nil {
                Button { change(.folded) } label: { chevron.frame(width: 44, height: 44).contentShape(Rectangle()) }
                    .accessibilityLabel("Fold shelf")
            }
        }
    }

    private var chevron: some View {
        Image(systemName: "chevron.up").font(DesignTokens.typeFootnote).rotationEffect(.degrees(expanded ? 180 : 0))
    }

    private func mark(_ status: WatchActivity.Status) -> some View {
        let symbol = switch status {
        case .working: "ellipsis.circle.fill"
        case .failed: "exclamationmark.triangle.fill"
        case .finished: "checkmark.circle"
        case .stopped: "stop.circle"
        }
        return Image(systemName: symbol).frame(width: 20).accessibilityLabel(Text(verbatim: status.rawValue))
    }

    private func row(_ helper: HelperShelf.Helper) -> some View {
        Button { followsEnd = true; change(.steps(helper.id)) } label: {
            HStack(spacing: 10) {
                mark(helper.status)
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: helper.title).fontWeight(.medium).foregroundStyle(DesignTokens.textPrimary)
                    if let line = helper.latestLine { Text(verbatim: line).font(DesignTokens.typeFootnote) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "chevron.right").font(DesignTokens.typeCaption).accessibilityHidden(true)
            }
            .padding(.leading, helper.via == nil ? 0 : 20)
            .padding(.horizontal, 14).padding(.vertical, 8).frame(minHeight: 44).contentShape(Rectangle())
        }
        .accessibilityIdentifier("helpers.row.\(helper.id)")
        .accessibilityHint("Show steps")
    }

    private func steps(_ helper: HelperShelf.Helper) -> some View {
        LazyVStack(alignment: .leading, spacing: 8) {
            if helper.status == .failed || helper.status == .stopped {
                Label(helper.status == .failed ? "Helper failed" : "Helper stopped",
                      systemImage: helper.status == .failed ? "exclamationmark.triangle" : "stop.circle")
            } else if helper.rows.isEmpty {
                Text(helper.status == .working ? "Waiting for helper steps…" : "No steps recorded")
            }
            ForEach(helper.rows) { item in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    if let status = item.status { mark(status) }
                    VStack(alignment: .leading, spacing: 4) {
                        if let author = item.record.kind.author {
                            Text(verbatim: author).font(.caption.weight(.semibold))
                        }
                        Text(verbatim: item.text).foregroundStyle(DesignTokens.textPrimary)
                        if !item.lines.isEmpty { Text(verbatim: item.lines.joined(separator: "\n")).font(DesignTokens.typeMono) }
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .lineLimit(nil).padding(.horizontal, 14).padding(.vertical, 8)
    }
}
