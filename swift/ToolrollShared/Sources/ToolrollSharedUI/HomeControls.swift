import SwiftUI
import ToolrollShared

public struct HomeModes: View {
    @Binding var mode: String
    @Environment(\.dynamicTypeSize) private var size
    @Environment(\.toolrollThemeColors) private var colors

    public init(_ mode: Binding<String>) { _mode = mode }

    public var body: some View {
        if size.isAccessibilitySize {
            menu
        } else {
            // Where the three don't fit, one menu: none of them is ever cut or out of sight.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: DesignTokens.spaceXs) { modes }.fixedSize()
                menu
            }
        }
    }

    private var menu: some View {
        Menu {
            Picker("Send to", selection: $mode) {
                ForEach(Self.titles, id: \.self) { Text(verbatim: $0).tag($0.lowercased()) }
            }
            .pickerStyle(.inline)
        } label: {
            chip(active: true) {
                Text(verbatim: mode.capitalized)
                Image(systemName: "chevron.down").font(DesignTokens.typeCaption).accessibilityHidden(true)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Send to")
        .accessibilityValue(mode.capitalized)
        .accessibilityIdentifier("home.mode")
        .homeControlSize("Send to " + mode.capitalized)
    }

    #if os(macOS)
    private static let titles = ["Lead", "Swarm", "Workflow", "Task", "Chat"]
    #else
    private static let titles = ["Lead", "Swarm", "Workflow", "Task"]
    #endif

    // Avoid ForEach inside ViewThatFits so SwiftUI's AsyncRenderer never invokes a MainActor closure off-thread.
    @ViewBuilder
    private var modes: some View {
        modeButton("Lead")
        modeButton("Swarm")
        modeButton("Workflow")
        modeButton("Task")
        #if os(macOS)
        modeButton("Chat")
        #endif
    }

    private func modeButton(_ title: String) -> some View {
        let active = mode == title.lowercased()
        return Button { mode = title.lowercased() } label: {
            chip(active: active) {
                if active { Image(systemName: "checkmark").font(DesignTokens.typeCaption.bold()).accessibilityHidden(true) }
                Text(verbatim: title)
            }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(title)
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityIdentifier("home." + title.lowercased())
    }

    /// The chosen one is ink with a check, so it is the strongest in light, in dark and without color. The others are words.
    private func chip<Label: View>(active: Bool, @ViewBuilder label: () -> Label) -> some View {
        HStack(spacing: DesignTokens.spaceXs) { label() }
            .font(DesignTokens.typeCallout.weight(active ? .semibold : .medium)).fixedSize()
            .foregroundStyle(active ? colors.surfaceCell : DesignTokens.textPrimary)
            .padding(.horizontal, DesignTokens.spaceSm).padding(.vertical, DesignTokens.spaceXs)
            .background(active ? DesignTokens.textPrimary : .clear, in: Capsule())
            // Slimmer than what takes the tap, so the ink never touches the words above it.
            .frame(minHeight: homeTarget)
            .contentShape(Rectangle())
    }
}

public extension View {
    /// Controls beside the text stop growing where the system's own bars do. Holding one shows it large.
    func homeControlSize(_ words: String) -> some View {
        dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .accessibilityShowsLargeContentViewer { Text(verbatim: words) }
    }
}

public struct HomeCrewTitleSlot: View {
    let open: () -> Void

    public init(open: @escaping () -> Void) { self.open = open }

    public var body: some View {
        Button(action: open) {
            Image(systemName: "person.3.fill")
                .dynamicTypeSize(...DynamicTypeSize.large)
                .frame(minWidth: homeTarget, minHeight: homeTarget)
                .contentShape(Rectangle())
        }
        .accessibilityLabel("Crew")
        .accessibilityHint("Opens Lead chat")
        .accessibilityIdentifier("home.crew")
        .help("Crew · Open Lead chat")
    }
}

#if os(iOS)
let homeTarget = DesignTokens.targetTouch
private let homeLaneField = true
#else
let homeTarget = DesignTokens.targetDesktop
/// The page behind the agents is the field color on the Mac.
private let homeLaneField = false
#endif
private let homeInset = DesignTokens.spaceMd

private struct HomeSolidModifier: ViewModifier {
    let radius: CGFloat
    let field: Bool
    @Environment(\.toolrollThemeColors) private var colors

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius)
        content
            .background(field ? colors.surfaceField : .clear, in: shape)
            .background(colors.surfaceCell, in: shape)
    }
}

public extension View {
    /// On iPhone the list scrolls under these, and the field fill alone lets its words show through.
    func homeSolid(_ radius: CGFloat, field: Bool = true) -> some View {
        modifier(HomeSolidModifier(radius: radius, field: field))
    }
}

public struct HomeCalm: View {
    let lanes: [LiveShelfModel.Lane]
    @Environment(\.toolrollThemeColors) private var colors
    public init(_ lanes: [LiveShelfModel.Lane]) { self.lanes = lanes }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            let title = lanes.count == 1 ? "1 agent running" : "\(lanes.count) agents running"
            Text(verbatim: lanes.isEmpty ? "All quiet" : title).font(DesignTokens.typeTitle2)
                .accessibilityAddTraits(.isHeader).accessibilityIdentifier("home.calm")
            ForEach(lanes.prefix(2)) { lane in
                Text(verbatim: lane.title + " · " + lane.activity)
                    .font(DesignTokens.typeCallout).foregroundStyle(.secondary).lineLimit(2)
            }
        }
        .padding(DesignTokens.spaceLg).frame(maxWidth: .infinity, alignment: .leading)
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card))
    }
}

enum NoteFocusRequest {
    case idle, pending, finished

    mutating func begin(alreadyFocused: Bool) -> Bool {
        guard self == .idle else { return false }
        self = alreadyFocused ? .finished : .pending
        return self == .pending
    }

    mutating func shouldRetry(focused: Bool) -> Bool {
        guard focused || self == .pending else { return false }
        self = .finished
        return !focused
    }
}

struct NoteFocus: ViewModifier {
    @FocusState.Binding var focus: Bool
    var id: String? = nil
    @State private var request = NoteFocusRequest.idle

    func body(content: Content) -> some View {
        content.focused($focus)
            .task(id: id) {
                request = .idle
                await Task.yield()
                guard !Task.isCancelled, request.begin(alreadyFocused: focus) else { return }
                focus = true
            }
            .onChange(of: focus) { _, focused in
                if request.shouldRetry(focused: focused) { focus = true }
            }
            .onDisappear { request = .finished }
    }
}

public struct HomeAgents: View {
    public typealias Lane = LiveShelfModel.Lane
    let lanes: [Lane]
    let send: @MainActor (Lane, String?) async throws -> String
    let open: ((Lane) -> Void)?
    @State private var active: String?
    @State private var drafts: [String: String] = [:]
    @State private var message: String?
    @State private var busy = false
    @FocusState private var editing: Bool

    private let compact: Bool
    @State private var hidden = false
    @Environment(\.toolrollThemeColors) private var colors

    public init(
        _ lanes: [Lane],
        compact: Bool = false,
        open: ((Lane) -> Void)? = nil,
        send: @escaping @MainActor (Lane, String?) async throws -> String
    ) {
        self.lanes = lanes
        self.compact = compact
        self.open = open
        self.send = send
    }

    private var earliestStart: Date? {
        lanes.compactMap(\.runningSince).min()
    }

    private var summaryHeading: String {
        if lanes.count == 1, let only = lanes.first {
            return "Working · \(only.title)"
        }
        return "Working · \(lanes.count) agents"
    }

    public var body: some View {
        if !lanes.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    ActiveWorkRing(size: 13, lineWidth: 1.6, color: DesignTokens.statusWorking)
                    Text(verbatim: summaryHeading)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(DesignTokens.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 6)
                    if let earliestStart {
                        LiveElapsedLabel(since: earliestStart, color: DesignTokens.textSecondary)
                    }
                    Button(hidden ? "Show" : "Hide") {
                        hidden.toggle()
                    }
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(DesignTokens.textSecondary)
                    .buttonStyle(.plain)
                    if lanes.count == 1, let only = lanes.first {
                        Button("Stop", role: .destructive) { act(only, nil) }
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(DesignTokens.textPrimary)
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("agent.stop")
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 4)

                if !hidden || active != nil || busy || message != nil {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(lanes) { lane in
                            subagentRow(lane)
                        }
                    }
                }

                if let lane = lanes.first(where: { $0.id == active }) {
                    HStack(spacing: 8) {
                        Button("Stop", role: .destructive) { act(lane, nil) }
                            .foregroundStyle(DesignTokens.statusFailed)
                            .fixedSize().frame(minHeight: homeTarget)
                            .accessibilityIdentifier("agent.stop")
                        TextField("Steer \(lane.title)…", text: Binding(get: { drafts[lane.id] ?? "" }, set: { drafts[lane.id] = $0 }))
                            .textFieldStyle(.plain).modifier(NoteFocus(focus: $editing, id: lane.id))
                            .accessibilityIdentifier("agent.note")
                            .padding(.horizontal, DesignTokens.spaceMd).frame(minHeight: homeTarget)
                            .homeSolid(DesignTokens.Radius.field)
                        Button("Send") { if let note = drafts[lane.id] { act(lane, note) } }
                            .disabled(drafts[lane.id, default: ""].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            .fixedSize().frame(minHeight: homeTarget)
                            .accessibilityIdentifier("agent.send")
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(DesignTokens.textPrimary)
                    .padding(.horizontal, homeInset)
                    .homeSolid(DesignTokens.Radius.field, field: false)
                }

                if let message {
                    Text(verbatim: message)
                        .font(DesignTokens.typeCallout)
                        .padding(.horizontal, homeInset)
                        .homeSolid(DesignTokens.Radius.field, field: false)
                }
            }
            .padding(.vertical, 4)
            .disabled(busy)
        }
    }

    private func subagentRow(_ lane: Lane) -> some View {
        HStack(spacing: 8) {
            Text("└")
                .font(.system(size: 12, weight: .regular, design: .monospaced))
                .foregroundStyle(DesignTokens.textTertiary)
                .padding(.leading, 4)
                .accessibilityHidden(true)

            Button {
                message = nil
                if let open {
                    open(lane)
                } else {
                    active = active == lane.id ? nil : lane.id
                    if active == nil { editing = false }
                }
            } label: {
                HStack(spacing: 7) {
                    AgentFace(agent: lane.provider, status: .working, size: 16, badge: false)
                        .accessibilityHidden(true)
                    Text(verbatim: lane.title)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(DesignTokens.textPrimary)
                        .lineLimit(1)
                    if !lane.activity.isEmpty {
                        Text(verbatim: lane.activity)
                            .font(.system(size: 11.5))
                            .foregroundStyle(DesignTokens.textSecondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    Spacer(minLength: 6)
                    Text("Running")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(DesignTokens.textWorking)
                    if let since = lane.runningSince {
                        LiveElapsedLabel(since: since, color: DesignTokens.textSecondary)
                    }
                    if open != nil {
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(DesignTokens.textSecondary)
                            .accessibilityHidden(true)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("agent." + lane.id)
            .accessibilityLabel("Open running agent, " + lane.title + ", " + lane.activity)
            .accessibilityValue(lane.provider)
            .accessibilityAddTraits(active == lane.id ? .isSelected : [])

            Button {
                message = nil
                active = active == lane.id ? nil : lane.id
                if active == nil { editing = false }
            } label: {
                Image(systemName: active == lane.id ? "xmark" : "ellipsis")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(DesignTokens.textSecondary)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(active == lane.id ? "Close steer controls" : "Steer or stop \(lane.title)")
        }
        .padding(.horizontal, 6)
        .background(colors.surfaceCell.opacity(0.6), in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
    }

    private func act(_ lane: Lane, _ note: String?) {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                message = try await send(lane, note)
                if note != nil { drafts[lane.id] = nil }
                active = nil
            } catch { message = error.localizedDescription }
        }
    }
}

public extension View {
    func homeTracking(_ paused: Binding<Bool>) -> some View {
        modifier(HomeInteraction(paused: paused))
    }
}

private struct HomeInteraction: ViewModifier {
    @Binding var paused: Bool
    #if os(iOS)
    @State private var pressing = false
    #else
    @GestureState private var pressing = false
    #endif
    @State private var scrolling = false

    func body(content: Content) -> some View {
        #if os(iOS)
        let pressable = content.background {
            TouchWatcher(began: { pressing = true }, finished: { pressing = false }).accessibilityHidden(true)
        }
        #else
        let pressable = content.simultaneousGesture(LongPressGesture(minimumDuration: .infinity)
            .updating($pressing) { down, state, _ in state = down })
        #endif
        let tracked = pressable
            .onChange(of: pressing || scrolling) { _, active in paused = active }
            .onDisappear { paused = false }
        if #available(macOS 15, iOS 18, *) {
            tracked.onScrollPhaseChange { _, phase in scrolling = phase != .idle }
        } else {
            #if os(macOS)
            tracked.onReceive(NotificationCenter.default.publisher(for: NSScrollView.willStartLiveScrollNotification)) { _ in scrolling = true }
                .onReceive(NotificationCenter.default.publisher(for: NSScrollView.didEndLiveScrollNotification)) { _ in scrolling = false }
            #else
            tracked
            #endif
        }
    }
}

public struct HomeStack<Item: Identifiable & Equatable, Content: View>: View where Item.ID == String {
    let items: [Item]
    let lanes: [LiveShelfModel.Lane]
    let paused: Bool
    let priority: (Item) -> HomePriority
    let card: (Item, Bool) -> Content
    @State private var snapshot: [Item]?
    @State private var calm: [LiveShelfModel.Lane]?
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.toolrollThemeColors) private var colors

    public init(_ items: [Item], lanes: [LiveShelfModel.Lane], paused: Bool,
                priority: @escaping (Item) -> HomePriority, @ViewBuilder card: @escaping (Item, Bool) -> Content) {
        self.items = items
        self.lanes = lanes
        self.paused = paused
        self.priority = priority
        self.card = card
    }

    public var body: some View {
        let shown = snapshot ?? ordered()
        Group {
            if shown.isEmpty {
                Section { HomeCalm(calm ?? lanes).transition(.opacity).selectionDisabled() }
                    .listRowInsets(EdgeInsets()).listRowBackground(colors.surfaceCell)
            }
            ForEach(shown) { item in
                card(item, shown.first?.id == item.id).transition(.opacity)
            }
        }
        .onChange(of: items, initial: true) { _, _ in update() }
        .onChange(of: paused) { _, hold in if !hold { update() } }
        .onChange(of: lanes) { _, next in if !paused { calm = next } }
    }

    private func ordered() -> [Item] {
        let byID = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return HomePriority.order(items.map(priority), running: lanes.count).ids.compactMap { byID[$0] }
    }

    private func update() {
        guard snapshot == nil || !paused else { return }
        let next = ordered()
        withAnimation(reduced || snapshot == nil || snapshot?.first?.id == next.first?.id ? nil : .easeOut(duration: DesignTokens.motionFast)) {
            snapshot = next
            calm = lanes
        }
    }
}
