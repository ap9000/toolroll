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

    var shelfCompactPill: Bool {
        get { self[ShelfCompactPill.self] }
        set { self[ShelfCompactPill.self] = newValue }
    }
}

private enum ShelfClock: EnvironmentKey {
    static let defaultValue: (@Sendable () -> Date)? = nil
}

private enum ShelfHeight: EnvironmentKey {
    static let defaultValue: CGFloat = 240
}

private enum ShelfCompactPill: EnvironmentKey {
    static let defaultValue = false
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

/// Live work and the Lead's model on one line, two thirds to one third. Opened, the shelf takes the whole width and grows
/// upward; the model comes back when it closes. With nothing live, the model stays where it is.
public struct ShelfRow<Shelf: View, Pill: View>: View {
    private let expanded: Bool
    private let shown: Bool
    private let shelf: Shelf
    private let pill: Pill
    @Environment(\.dynamicTypeSize) private var size

    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var width
    #endif

    /// `shown`: false while the message doesn't go to the Lead, so its model says nothing.
    public init(expanded: Bool, shown: Bool = true, @ViewBuilder shelf: () -> Shelf, @ViewBuilder pill: () -> Pill) {
        self.expanded = expanded
        self.shown = shown
        self.shelf = shelf()
        self.pill = pill()
    }

    public var body: some View {
        let paired = shown && !expanded
        ShelfRowLayout(stacked: size >= .xLarge) {
            VStack(spacing: 0) { shelf }.environment(\.pairedShelf, paired)
                #if os(iOS)
                .transformEnvironment(\.liveShelfHeight) { height in
                    if width == .compact && !size.isAccessibilitySize {
                        height = min(height, 4 * DesignTokens.targetTouch + DesignTokens.spaceMd)
                    }
                }
                #endif
            if paired { VStack(spacing: 0) { pill } }
        }
    }
}

private struct PairedShelf: EnvironmentKey {
    static let defaultValue = false
}

private extension EnvironmentValues {
    var pairedShelf: Bool {
        get { self[PairedShelf.self] }
        set { self[PairedShelf.self] = newValue }
    }
}

struct ShelfRowLayout: Layout {
    let stacked: Bool
    let gap = DesignTokens.spaceSm

    func widths(_ width: CGFloat) -> (shelf: CGFloat, pill: CGFloat) {
        if stacked || width <= 320 { return (width, width) }
        let third = ((width - gap) / 3).rounded(.down)
        return (width - gap - third, third)
    }

    private func frames(_ width: CGFloat, _ subviews: Subviews) -> [CGRect] {
        func height(_ index: Int, _ width: CGFloat) -> CGFloat {
            subviews[index].sizeThatFits(.init(width: width, height: nil)).height
        }
        guard subviews.count == 2 else {
            return [CGRect(x: 0, y: 0, width: width, height: height(0, width))]
        }
        let wide = widths(width)
        let shelf = height(0, wide.shelf)
        let row = max(shelf, height(1, wide.pill))
        let below = wide.pill == width && shelf > 0
        return [CGRect(x: 0, y: 0, width: wide.shelf, height: shelf > 0 ? row : 0),
                CGRect(x: width - wide.pill, y: below ? row + gap : 0, width: wide.pill, height: row)]
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? subviews.map { $0.sizeThatFits(.unspecified).width }.reduce(gap, +)
        return CGSize(width: width, height: frames(width, subviews).last?.maxY ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, rect) in zip(subviews, frames(bounds.width, subviews)) {
            view.place(at: CGPoint(x: bounds.minX + rect.minX, y: bounds.minY + rect.minY),
                       proposal: ProposedViewSize(rect.size))
        }
    }
}

/// A Mac message box's line: the shelf, then what stands at the end. The widest of those gives way first, then the
/// shelf's timer, so its words stay whole for as long as anything else can shrink. Opened, the shelf takes a line of its own above them. It stays the same view, so what is open in it stays open.
public struct ShelfPillLayout: Layout {
    let expanded: Bool
    let gap = DesignTokens.spaceSm
    /// Narrower than this, a name says too little.
    let least: CGFloat = 96

    public init(expanded: Bool) { self.expanded = expanded }

    /// Widths that fit. `shelf` is the shelf in full and `short` without its timer.
    func widths(_ width: CGFloat, shelf: CGFloat, short: CGFloat, ends: [CGFloat]) -> (shelf: CGFloat, ends: [CGFloat]) {
        func fit(_ line: CGFloat) -> [CGFloat] {
            var ends = ends
            let pieces = ends.count + (line > 0 ? 1 : 0)
            var over = ends.reduce(line + gap * CGFloat(max(0, pieces - 1)), +) - width
            while over > 0.5, let widest = ends.max(), widest > 0, let at = ends.firstIndex(of: widest) {
                let second = ends.enumerated().filter { $0.offset != at }.map(\.element).max() ?? 0
                let cut = widest > second ? min(over, widest - second) : min(over, 1)
                ends[at] = widest - cut
                over -= cut
            }
            return ends
        }
        if expanded { return (width, fit(0)) }
        for line in [shelf, short] {
            let fitted = fit(line)
            if zip(fitted, ends).allSatisfy({ $0 >= min($1, least) }) { return (line, fitted) }
        }
        let floor = ends.map { min($0, least) }
        let left = floor.reduce(width - gap * CGFloat(ends.count), -)
        return left >= least ? (min(short, left), floor) : (min(short, least), fit(min(short, least)))
    }

    private func frames(_ width: CGFloat, _ views: Subviews) -> [CGRect] {
        guard let first = views.first else { return [] }
        let ideal = first.sizeThatFits(.unspecified), rest = views.dropFirst()
        let shown = ideal.height > 0
        let short = shown ? first.sizeThatFits(.init(width: ideal.width - 1, height: nil)).width : 0
        let fit = widths(width, shelf: shown ? ideal.width : 0, short: short, ends: rest.map { $0.sizeThatFits(.unspecified).width })
        let shelf = shown ? first.sizeThatFits(.init(width: fit.shelf, height: nil)) : .zero
        let ends = zip(rest, fit.ends).map { $0.sizeThatFits(.init(width: $1, height: nil)) }
        let row = ends.map(\.height).reduce(expanded ? 0 : shelf.height, max)
        let top = expanded && shown ? shelf.height + (row > 0 ? gap : 0) : 0
        var x = width, back: [CGRect] = []
        for (size, wide) in zip(ends, fit.ends).reversed() {
            let taken = min(size.width, wide)
            x -= taken
            back.append(CGRect(x: x, y: top + (row - size.height) / 2, width: taken, height: size.height))
            if taken > 0 { x -= gap }
        }
        return [CGRect(x: 0, y: expanded ? 0 : (row - shelf.height) / 2, width: fit.shelf, height: shelf.height)] + back.reversed()
    }

    public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width.flatMap { $0.isFinite ? $0 : nil } ?? subviews.map { $0.sizeThatFits(.unspecified).width }.reduce(gap * 2, +)
        return CGSize(width: width, height: frames(width, subviews).map(\.maxY).max() ?? 0)
    }

    public func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, rect) in zip(subviews, frames(bounds.width, subviews)) {
            view.place(at: CGPoint(x: bounds.minX + rect.minX, y: bounds.minY + rect.minY), proposal: ProposedViewSize(rect.size))
        }
    }
}

public extension View {
    /// The closed shelf's own surface, for what stands beside it.
    func shelfSurface() -> some View {
        modifier(ShelfSurface(expanded: false, helpers: false))
            .shadow(color: DesignTokens.separator.opacity(0.25), radius: 10, y: 4)
    }

    /// Compact pill surface for macOS toolbar chips sitting above the Lead composer.
    func shelfPillSurface() -> some View {
        modifier(ShelfSurface(expanded: false, helpers: false, compactPill: true))
            .shadow(color: DesignTokens.separator.opacity(0.18), radius: 6, y: 2)
    }
}

private struct ShelfSurface: ViewModifier {
    let expanded: Bool
    let helpers: Bool
    var compactPill = false
    @Environment(\.toolrollInterface) private var style
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceTransparency) private var opaque

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: compactPill ? DesignTokens.Radius.card : helpers ? DesignTokens.Radius.shelf : expanded ? DesignTokens.spaceXl : DesignTokens.radiusComposer,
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
    @Environment(\.pairedShelf) private var paired
    @Environment(\.shelfCompactPill) private var compactPill
    let expanded: Bool
    let feedback: Bool
    var helpers = false
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.liveShelfHeight) private var limit
    @Environment(\.colorSchemeContrast) private var contrast

    func body(content: Content) -> some View {
        let muted = contrast == .increased ? DesignTokens.textPrimary : DesignTokens.textSecondaryOpaque
        let pill = compactPill && !expanded
        content
            .frame(maxHeight: expanded ? limit : nil)
            .fixedSize(horizontal: false, vertical: !paired)
            .font(.subheadline)
            .foregroundStyle(muted)
            .buttonStyle(.plain)
            .multilineTextAlignment(.leading)
            .lineLimit(size.isAccessibilitySize ? nil : 1)
            .truncationMode(.tail)
            .modifier(ShelfSurface(expanded: expanded, helpers: helpers, compactPill: pill))
            .shadow(color: DesignTokens.separator.opacity(pill ? 0.18 : 0.25), radius: pill ? 6 : 10, y: pill ? 2 : 4)
            .padding(.bottom, pill ? 0 : 2)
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
    @Environment(\.pairedShelf) private var paired
    @Environment(\.shelfCompactPill) private var compactPill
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
    private let chose: (Bool) -> Void
    @Environment(\.toolrollScrolling) private var scrolling
    private enum Focus: Hashable { case summary, back, project(String) }
    @AccessibilityFocusState(for: .voiceOver) private var focus: Focus?
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @State private var movingRows = false
    @State private var movingTabs = false
    @State private var mounted = false
    @State private var resizeTicket: UUID?

    /// `chose`: the person opened or closed it, which is what the app remembers.
    public init(_ model: LiveShelfModel, selection: Binding<LiveShelfModel.Selection>,
                compact: Bool = false, visible: Bool = true, handlesEscape: Bool = true,
                dismissInput: @escaping () -> Void = {}, resizing: @escaping (Bool) -> Void = { _ in },
                chose: @escaping (Bool) -> Void = { _ in },
                open: @escaping (LiveShelfModel.Thread) -> Void) {
        self.model = model
        _selection = selection
        self.compact = compact
        self.open = open
        self.visible = visible
        self.handlesEscape = handlesEscape
        self.dismissInput = dismissInput
        self.resizing = resizing
        self.chose = chose
    }

    /// Where the words, the lines and the chevrons start and end: the same as inside a card.
    static let inset = DesignTokens.spaceLg

    #if os(iOS)
    private let target = DesignTokens.targetTouch
    private let rowHeight = DesignTokens.targetTouch
    #else
    private let target: CGFloat = 40
    private let rowHeight: CGFloat = 60
    #endif

    private let primary = DesignTokens.textPrimary
    @Environment(\.colorSchemeContrast) private var contrast
    private var muted: Color { contrast == .increased ? primary : DesignTokens.textSecondaryOpaque }
    private var drawing: Bool { mounted && visible && phase == .active }
    private var still: Bool { reduced || voiceOver || !drawing || scrolling || movingRows || movingTabs }
    private var large: Bool { typeSize.isAccessibilitySize }
    private var expanded: Bool { selection.expanded && !compact }
    private var scrollingHeader: Bool { large && expanded }

    private func change(_ update: (inout LiveShelfModel.Selection) -> Void) {
        var next = selection
        update(&next)
        next.reconcile(model)
        // The conversation needs the same transaction as the inset to keep its native end anchor.
        guard next != selection else { return }
        if next.expanded != selection.expanded { chose(next.expanded) }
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
                    if !scrollingHeader { header.fixedSize(horizontal: false, vertical: !paired) }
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
        .onChange(of: selection) { old, new in
            guard voiceOver, old.project != new.project || old.expanded != new.expanded else { return }
            if !new.expanded { focus = .summary }
            else if new.project != nil { focus = .back }
            else if let id = old.project, model.projects.contains(where: { $0.id == id }) { focus = .project(id) }
            else { focus = .summary }
        }
    }

    private func endResize() {
        guard resizeTicket != nil else { return }
        resizeTicket = nil
        resizing(false)
    }

    private var contents: some View {
        let pinnedTabs = !large && project != nil && limit > target * 3
        return VStack(spacing: 0) {
            if !scrollingHeader { Divider().padding(.horizontal, Self.inset) }
            if pinnedTabs, let project, let lane { tabs(project, lane).fixedSize(horizontal: false, vertical: true) }
            rows(pinnedTabs: pinnedTabs)
        }
    }

    private enum RowAnchor: Hashable { case top }

    private func rows(pinnedTabs: Bool) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(spacing: 0) {
                    if scrollingHeader { header; Divider().padding(.horizontal, Self.inset) }
                    if let project, let lane {
                        if !pinnedTabs { tabs(project, lane) }
                        steps(lane).id(lane.id)
                    } else {
                        let groups = selection.projects(in: model)
                        ForEach(groups) { group in
                            projectRow(group)
                            if group.id != groups.last?.id { Divider().padding(.horizontal, LiveShelfView.inset) }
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
                        .padding(.leading, LiveShelfView.inset)
                        .frame(maxWidth: .infinity, minHeight: target, alignment: .leading).contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("shelf.back")
                    .accessibilityFocused($focus, equals: .back)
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
            if !(compactPill && !expanded) {
                chevron.padding(.trailing, Self.inset).frame(height: target)
                    .allowsHitTesting(false).accessibilityHidden(true)
            }
        }
    }

    private var chevron: some View {
        Image(systemName: expanded ? "chevron.down" : "chevron.up")
            .font(compactPill && !expanded ? DesignTokens.typeCaption.weight(.semibold) : DesignTokens.typeFootnote).foregroundStyle(muted)
            .contentTransition(still ? .identity : .opacity)
    }

    private var summary: some View {
        let pill = compactPill && !expanded
        return Button {
            if compact { dismissInput() } else { change { $0.expanded.toggle() } }
        } label: {
            ViewThatFits(in: .horizontal) {
                if earliestRunningSince != nil {
                    summaryLine(pill, timed: true)
                }
                summaryLine(pill, timed: false)
                if let asks = model.asks {
                    summaryLine(pill, timed: false, priority: asks)
                }
            }
            .padding(.horizontal, pill ? DesignTokens.spaceMd : LiveShelfView.inset)
            .frame(maxWidth: pill ? nil : .infinity, minHeight: pill ? DesignTokens.space3xl : target,
                   maxHeight: pill ? DesignTokens.space3xl : paired ? .infinity : nil, alignment: .leading)
            .contentShape(Rectangle())
        }
        #if os(iOS)
        // Outside the scroll view a short swipe can still end inside the button's press tolerance.
        .highPriorityGesture(DragGesture(), including: scrollingHeader ? .subviews : .all)
        #endif
        .accessibilityIdentifier("shelf.summary")
        .accessibilityFocused($focus, equals: .summary)
        .accessibilityLabel(Text(verbatim: model.summary))
        .accessibilityHint(compact ? "Dismiss the keyboard to show projects" : expanded ? "Hide projects" : "Show projects")
        #if os(macOS)
        .keyboardShortcut(handlesEscape && expanded ? .cancelAction : nil)
        #endif
    }

    private func summaryLine(_ pill: Bool, timed: Bool, priority: String? = nil) -> some View {
        HStack(spacing: DesignTokens.spaceSm) {
            if model.live != nil && priority == nil {
                ActiveWorkRing(size: pill ? DesignTokens.spaceMd : 13, lineWidth: 1.6, color: DesignTokens.statusWorking)
            }
            (priority.map { Text(verbatim: $0).fontWeight(.medium).foregroundStyle(primary) } ?? words)
                .font(pill ? DesignTokens.typeCallout.weight(.medium) : DesignTokens.typeFootnote).monospacedDigit()
                .lineLimit(pill ? 1 : nil).fixedSize(horizontal: false, vertical: !pill)
            if !pill { Spacer(minLength: 0) }
            if timed, let earliest = earliestRunningSince {
                LiveElapsedLabel(since: earliest, color: muted)
            }
            if pill {
                chevron
            } else {
                chevron.hidden()
            }
        }
    }

    /// What needs the person stands out, in words.
    private var words: Text {
        guard let asks = model.asks else { return Text(verbatim: model.summary) }
        let ask = Text(verbatim: asks).fontWeight(.medium).foregroundStyle(primary)
        return model.live.map { ask + Text(verbatim: " · " + $0) } ?? ask
    }

    private var earliestRunningSince: Date? {
        model.projects.flatMap(\.lanes).compactMap(\.runningSince).min()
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
                Image(systemName: "chevron.right").font(DesignTokens.typeCaption).foregroundStyle(muted)
            }
            .padding(.vertical, large ? 8 : 2)
            .frame(minHeight: rowHeight).contentShape(Rectangle())
        }
        .accessibilityIdentifier("shelf.project.\(group.id)")
        .accessibilityLabel(Text(verbatim: "\(group.heading), \(group.subheading), \(group.count)"))
        .accessibilityFocused($focus, equals: .project(group.id))
        .padding(.horizontal, LiveShelfView.inset)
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
            .padding(.horizontal, LiveShelfView.inset)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .trackScrollMotion($movingTabs)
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
                    Image(systemName: done ? "checkmark" : active ? "arrow.right" : "minus")
                        .frame(width: DesignTokens.spaceLg).accessibilityHidden(true)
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
        .padding(.horizontal, LiveShelfView.inset)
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
                    if !scrolling { Divider().padding(.horizontal, LiveShelfView.inset) }
                    ScrollView {
                        VStack(spacing: 0) {
                            if scrolling { heading; Divider().padding(.horizontal, LiveShelfView.inset) }
                            if let current {
                                steps(current)
                            } else {
                                ForEach(model.helpers) { helper in
                                    row(helper)
                                    if helper.id != model.helpers.last?.id { Divider().padding(.horizontal, LiveShelfView.inset) }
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
                    if current == nil { chevron.padding(.trailing, LiveShelfView.inset) }
                }
                .dynamicTypeSize(...(scrolling && current != nil ? DynamicTypeSize.accessibility5 : .accessibility1))
                .lineLimit(scrolling ? nil : 1).padding(.leading, LiveShelfView.inset).frame(minHeight: 44).contentShape(Rectangle())
            }
            .accessibilityIdentifier(current == nil ? "helpers.summary" : "helpers.back")
            .accessibilityLabel(Text(verbatim: current.map { "Back to helpers, \($0.title)" } ?? model.summary))
            .accessibilityValue(Text(verbatim: expanded ? "" : model.latest ?? ""))
            .accessibilityHint(compact ? "Dismiss the keyboard" : current != nil ? "Show all helpers" : expanded ? "Hide helpers" : "Show helpers")
            #if os(macOS)
            .keyboardShortcut(expanded && handlesEscape ? .cancelAction : nil)
            #endif
            if current != nil {
                Button { change(.folded) } label: { chevron.padding(.trailing, LiveShelfView.inset).frame(minWidth: 44, minHeight: 44, alignment: .trailing).contentShape(Rectangle()) }
                    .accessibilityLabel("Fold shelf")
            }
        }
    }

    private var chevron: some View {
        Image(systemName: "chevron.up").font(DesignTokens.typeFootnote).rotationEffect(.degrees(expanded ? 180 : 0))
    }

    @ViewBuilder
    private func mark(_ status: WatchActivity.Status) -> some View {
        switch status {
        case .working:
            ActiveWorkRing(size: 14, lineWidth: 1.6, color: DesignTokens.statusWorking)
                .frame(width: 20)
                .accessibilityLabel(Text(verbatim: status.rawValue))
        case .failed:
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(DesignTokens.statusFailed)
                .frame(width: 20)
                .accessibilityLabel(Text(verbatim: status.rawValue))
        case .finished:
            Image(systemName: "checkmark.circle.fill")
                .foregroundStyle(DesignTokens.statusDone)
                .frame(width: 20)
                .accessibilityLabel(Text(verbatim: status.rawValue))
        case .stopped:
            Image(systemName: "stop.circle")
                .foregroundStyle(DesignTokens.textSecondaryOpaque)
                .frame(width: 20)
                .accessibilityLabel(Text(verbatim: status.rawValue))
        }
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
            .padding(.horizontal, LiveShelfView.inset).padding(.vertical, 8).frame(minHeight: 44).contentShape(Rectangle())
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
                        if !item.lines.isEmpty {
                            Text(verbatim: item.lines.joined(separator: "\n"))
                                .font(DesignTokens.typeMono)
                                .foregroundStyle(DesignTokens.textPrimary)
                                .padding(8)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(DesignTokens.surfaceRaised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                        }
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .lineLimit(nil).padding(.horizontal, LiveShelfView.inset).padding(.vertical, 8)
    }
}
