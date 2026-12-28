import SwiftUI
import ToolrollCompanionCore
import enum ToolrollShared.HostBadgePolicy
import enum ToolrollShared.RepoPill
import enum ToolrollShared.ThreadBucket
import ToolrollSharedUI
import struct ToolrollShared.SessionUsage
import struct ToolrollShared.LiveShelfModel

extension View {
    @MainActor func runningUsage(_ app: CompanionAppState, visible: Bool) -> some View {
        let scope = visible && !app.isOffline && !app.isDemoMode && app.liveFleetTiles.contains(where: { $0.isActive && $0.local == true }) ? app.chatScope : nil
        return watchSessionUsage(scope: scope) {
            let fleet = try await app.chatFetch(scope: scope) { try await $0.agentsLiveWithUsage() }
            var readings: [Int: SessionUsage] = [:]
            for tile in fleet.tiles where tile.isActive { readings[tile.runId] = tile.usage }
            return readings
        }
    }
}

struct LiveThreadCard: View {
    let card: ThreadCard
    var defaultHost: String? = nil
    var offline = false
    var stale = false
    let open: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        Button(action: open) {
            ThreadCardLabel(
                card: card,
                defaultHost: defaultHost,
                offline: offline,
                stale: stale,
                dynamicTypeSize: dynamicTypeSize
            ).equatable()
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityHint("Open thread")
    }
}

private struct ThreadCardLabel: View, Equatable {
    let card: ThreadCard
    let defaultHost: String?
    let offline: Bool
    var stale = false
    let dynamicTypeSize: DynamicTypeSize

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.card == rhs.card
            && lhs.defaultHost == rhs.defaultHost
            && lhs.offline == rhs.offline
            && lhs.stale == rhs.stale
            && lhs.dynamicTypeSize == rhs.dynamicTypeSize
    }

    private var workTone: WorkTone? {
        guard !offline && !stale else { return nil }
        switch card.status {
        case .asking: return .needs
        case .working: return .live
        case .stuck: return .failed
        case .fine: return .done
        case .waiting, .unknown: return nil
        }
    }

    private var previewText: String {
        if offline { return "\(card.agent) · Mac unreachable" }
        if stale { return card.agent }
        if let activity = card.activity, !activity.isEmpty {
            // How the thread stands comes first: what is cut off at the end is the activity.
            return "\(card.summary) · \(activity)"
        }
        return card.summary
    }

    var body: some View {
        let hostBadge = HostBadgePolicy.nonDefaultHost(host: card.host, defaultHost: defaultHost)
        let compactAge = RepoPill.compactAge(card.age)
        HStack(alignment: .center, spacing: 10) {
            VStack(alignment: .leading, spacing: 5) {
                HStack(alignment: .center, spacing: 6) {
                    if let tone = workTone {
                        StatusGlyph(tone, size: 12)
                    }
                    Text(card.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.ink)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                        .truncationMode(.tail)
                    Spacer(minLength: 6)
                    if !compactAge.isEmpty {
                        Text(compactAge)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(ToolrollTheme.muted)
                            .lineLimit(1)
                            .fixedSize()
                    }
                }

                HStack(alignment: .center, spacing: 6) {
                    RepoPillView(project: card.project, size: .compact)
                    Text(previewText)
                        .font(.footnote)
                        .foregroundStyle(card.status == .stuck ? ToolrollTheme.danger : ToolrollTheme.muted)
                        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
                        .truncationMode(.tail)
                    if let hostBadge {
                        Spacer(minLength: 4)
                        HostBadgeView(host: hostBadge)
                    }
                }
            }
            Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// Wake at the next displayed second, minute or hour, aligned to this signal.
private struct SignalSchedule: TimelineSchedule {
    let signal: Date

    func entries(from startDate: Date, mode: TimelineScheduleMode) -> some Sequence<Date> {
        sequence(first: startDate) { date in
            let elapsed = date.timeIntervalSince(signal)
            if elapsed < 0 { return signal }
            let unit: TimeInterval = elapsed < 60 ? 1 : elapsed < 3600 ? 60 : 3600
            return signal.addingTimeInterval(((elapsed / unit).rounded(.down) + 1) * unit)
        }
    }
}

struct ThreadActivity: View {
    let card: ThreadCard
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.scenePhase) private var phase

    var body: some View {
        if let retry = card.retryAt, card.status == .waiting {
            Text("Retry scheduled for \(retry.formatted(date: .abbreviated, time: .shortened))").font(.footnote).foregroundStyle(.secondary)
        }
        if card.status == .working, let signal = card.signal, phase == .active {
            TimelineView(SignalSchedule(signal: signal)) { time in
                let layout = type.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(spacing: 8))
                layout {
                    if let activity = card.activity {
                        Text(card.quiet(at: time.date) ? "Last update · \(activity)" : activity).font(.subheadline.weight(.medium))
                    }
                    if !type.isAccessibilitySize && card.activity != nil { Spacer(minLength: 0) }
                    if let age = card.age(at: time.date) {
                        Text(age).font(.footnote).foregroundStyle(.secondary).monospacedDigit().layoutPriority(1)
                    }
                }
            }
        } else if let activity = card.activity {
            Text(activity).font(.subheadline).foregroundStyle(.secondary)
        }
    }
}

struct MessageReceipt: View {
    let state: String?
    let agent: String
    var answer = false
    var body: some View {
        if let words = ThreadReceipt.words(state, agent: agent, answer: answer) {
            let success = state == "used" || state == "received"
            Label(words, systemImage: success ? "checkmark" : state == "sent" ? "arrow.up" : "exclamationmark.circle")
                .font(.footnote.weight(.medium)).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .trailing)
        }
    }
}

struct TaskMessages: View {
    let messages: [TaskMessage]
    var body: some View {
        ForEach(messages, id: \.answer) { message in
            VStack(alignment: .trailing, spacing: 6) {
                OperatorBubble(text: message.text, status: nil)
                MessageReceipt(state: message.receipt, agent: message.agent ?? (message.receipt == "sent" ? "" : "The agent"),
                               answer: message.answer)
            }
        }
    }
}

struct ThreadsView: View {
    let app: CompanionAppState
    let chat: LeadChatModel
    var sidebar = false
    @Environment(\.scenePhase) private var phase
    @State private var expandedBuckets: Set<ThreadBucket> = [.needsYou, .running]
    private var page: Loadable<InboxPage> { app.inbox(.all) }
    private var groupedCards: [ThreadBucket: [ThreadCard]] {
        var groups: [ThreadBucket: [ThreadCard]] = [:]
        func add(_ card: ThreadCard) {
            let bucket: ThreadBucket = card.status == .unknown ? .running : card.status.group.bucket
            groups[bucket, default: []].append(card)
        }
        let asking = Set(page.value?.otherNeeds.compactMap(\.turboThread) ?? [])
        for item in chat.directList ?? [] { add(ThreadCard(item, turboPending: asking.contains(item.id))) }
        let legacy = app.macFeatures?.contains(DirectChat.liveFeature) != true
        for row in page.value?.rows ?? [] where legacy || row.threadAgent != nil || row.kind == .running || row.kind == .queued {
            add(ThreadCard(row, tile: app.liveTile(for: row.id)))
        }
        return groups
    }

    private func bucketExpansionBinding(_ bucket: ThreadBucket) -> Binding<Bool> {
        Binding(
            get: { expandedBuckets.contains(bucket) },
            set: { expanded in
                if expanded {
                    expandedBuckets.insert(bucket)
                } else {
                    expandedBuckets.remove(bucket)
                }
            }
        )
    }

    private var isStale: Bool {
        !app.isDemoMode && (app.isOffline || app.connection == .connecting || chat.directListStale)
    }

    private var snapshotUpdatedAt: Date? {
        CompanionSnapshot.threadsUpdatedAt(
            hasDirect: !(chat.directList?.isEmpty ?? true),
            directListSavedAt: chat.directListSavedAt,
            hasInbox: !(page.value?.rows.isEmpty ?? true),
            inboxUpdatedAt: app.inboxUpdatedAt(.all)
        )
    }

    var body: some View {
        NavigationStack(path: Binding(get: { chat.threadPath }, set: { chat.setThreadPath($0) })) {
            let items = groupedCards
            List {
                Group {
                    if app.isTerminal {
                        ContentUnavailableView {
                            Label(app.pairingFailure.title, systemImage: "exclamationmark.triangle")
                        } description: {
                            Text(app.pairingFailure.body)
                        } actions: {
                            Button("For you") { chat.selectTab(.work) }
                        }
                    } else if app.isOffline && items.isEmpty {
                        ContentUnavailableView {
                            Label("Mac unreachable", systemImage: "wifi.slash")
                        } actions: {
                            Button("Try again") { Task { _ = await app.reconnect(quiet: false) } }
                        }
                    } else {
                        if isStale && !items.isEmpty {
                            ThreadsStatusRow(
                                offline: app.isOffline,
                                connecting: app.connection == .connecting,
                                updatedAt: snapshotUpdatedAt,
                                onRetry: { Task { await reload() } }
                            )
                        }
                        if !app.isOffline, let problem = chat.directFailure ?? page.failure ?? page.value?.moreFailure {
                            VStack(alignment: .leading) {
                                Text(problem)
                                Button("Try again") { Task { await reload() } }.frame(minHeight: 44)
                            }
                        }
                        if let project = app.workProject {
                            Button("Show tasks outside \(project.name)") { app.workProject = nil }.frame(minHeight: 44)
                        }
                        if items.isEmpty && page.value?.next == nil && page.failure == nil && chat.directFailure == nil {
                            if page.phase == .loaded && chat.directList != nil {
                                ContentUnavailableView("No threads yet", systemImage: "bubble.left.and.bubble.right")
                            } else { ProgressView().frame(maxWidth: .infinity) }
                        }
                        ForEach(ThreadBucket.allCases) { bucket in
                            if let rows = items[bucket], !rows.isEmpty {
                                Section {
                                    if expandedBuckets.contains(bucket) {
                                        ForEach(rows) { card in
                                            LiveThreadCard(card: card, defaultHost: app.workspaceLabel, stale: isStale) { open(card) }
                                                .listRowInsets(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14))
                                        }
                                    }
                                } header: {
                                    CollapsibleBucketHeader(
                                        title: bucket.rawValue,
                                        count: rows.count,
                                        isExpanded: bucketExpansionBinding(bucket)
                                    )
                                    .textCase(nil)
                                }
                            }
                        }
                        if !app.isOffline, page.value?.next != nil {
                            Button("Load more") { Task { await app.loadMore(.all) } }.frame(minHeight: 44)
                        }
                    }
                }
                .themedRowSurface()
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(16)
            .themedGroupedSurface()
            .navigationTitle(chat.threadPath.isEmpty ? "Threads" : chat.returnTab.rawValue)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    if !app.isTerminal { Button("Ask Lead", systemImage: "plus") { chat.open(.lead) } }
                }
            }
            .runningUsage(app, visible: chat.tab == .threads && chat.threadPath.isEmpty && !isStale)
            .refreshable { await reload() }
            .task(id: "\(app.liveWorkTick)-\(chat.tab.rawValue)-\(app.refreshTick)-\(phase)-\(app.workProject?.id ?? "")-\(app.connection == .connected)") {
                guard phase == .active, chat.tab == .threads, !app.isTerminal else { return }
                guard app.isDemoMode || app.connection == .connected else {
                    if !app.isOffline { app.startBackgroundReconnect() }
                    return
                }
                await app.loadInbox(.all, quiet: page.value != nil)
                if !sidebar && !Task.isCancelled { await app.loadLiveFleet() }
            }
            .navigationDestination(for: ThreadPage.self) { selection in
                switch selection {
                case .direct(let id):
                    DirectChatView(app: app, chat: chat, id: id, scope: app.chatScope).id("\(app.chatScope ?? ""):\(id)")
                case .route(let route):
                    RouteScreen(appState: app, route: route)
                }
            }
        }
        .environment(\.openRoute, { route in
            if case .route(.diff) = chat.threadPath.last { chat.threadPath.removeLast() }
            chat.threadPath.append(.route(route))
        })
        .environment(\.replaceTaskRoute, { id in chat.openThread(.route(.task(id)), from: chat.returnTab) })
        .discardingLinks()
    }

    private func open(_ card: ThreadCard) {
        switch card.id {
        case .direct(let id): chat.openThread(.direct(id), from: .threads)
        case .task(let id): chat.openThread(.route(.task(id)), from: .threads)
        }
    }

    private func reload() async {
        guard !app.isTerminal else { return }
        if !app.isDemoMode && app.connection != .connected {
            guard await app.reconnect(quiet: false) else { return }
        }
        chat.reloadThreads += 1
        await app.loadInbox(.all, quiet: page.value != nil)
        await app.loadLiveFleet()
        await chat.readDirectList()
    }
}

/// Subtle, non-blocking indicator above cached threads while the relay reconnects or the Mac is asleep.
private struct ThreadsStatusRow: View {
    let offline: Bool
    let connecting: Bool
    let updatedAt: Date?
    let onRetry: () -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            HStack(spacing: 10) {
                if connecting && !offline {
                    ProgressView()
                        .controlSize(.small)
                    Text("Updating…")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                } else {
                    Image(systemName: offline ? "wifi.slash" : "clock")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                        .accessibilityHidden(true)
                    Text(statusText(now: context.date))
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                }
                Spacer(minLength: 8)
                if offline {
                    Button("Retry", action: onRetry)
                        .font(.footnote.weight(.medium))
                        .buttonStyle(.borderless)
                        .frame(minHeight: 44)
                }
            }
            .frame(minHeight: 36)
            .accessibilityElement(children: offline ? .contain : .combine)
        }
    }

    private func statusText(now: Date) -> String {
        let prefix = offline ? "Offline" : "Cached"
        guard let updatedAt else { return prefix }
        return "\(prefix) · Updated \(RelativeTime.ago(updatedAt, now: now))"
    }
}

struct RouteScreen: View {
    let appState: CompanionAppState
    let route: Route

    var body: some View {
        switch route {
        case .task(let id):
            TaskDetailView(appState: appState, taskId: id)
                .id(id)
        case .diff(let diff):
            DiffFileView(appState: appState, route: diff)
        case .terminals(let project):
            TerminalsListView(store: appState.phoneTerminals, initialProjectName: project)
        case .taskTerminal(let target):
            TaskTerminalsView(
                store: appState.phoneTerminals,
                taskID: target.taskID,
                taskTitle: target.taskTitle,
                projectName: target.projectName,
                runNumber: target.runNumber,
                commitShort: target.commitShort,
                commitFull: target.commitFull,
                commitIsResult: target.commitIsResult
            )
        case .terminalSession(let id, let direction):
            InteractiveTerminalScreen(
                store: appState.phoneTerminals,
                sessionID: id,
                direction: direction
            )
        }
    }
}

struct ThreadSteps: View {
    let card: ThreadCard

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !card.steps.isEmpty {
                ReportedSteps(steps: card.steps, active: true)
            }
            if card.signal == nil && card.activity == nil && card.steps.isEmpty {
                Text(card.summary).font(.footnote).foregroundStyle(.secondary)
            } else {
                ThreadActivity(card: card)
            }
        }
    }
}

struct ReportedSteps: View {
    let steps: [ThreadStep]
    let active: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(steps.indices, id: \.self) { i in
                let step = steps[i]
                let done = step.state == "completed"
                let current = step.state == "in_progress"
                let blocked = step.state == "blocked"
                let state = done ? "Complete" : blocked ? "Blocked" : current ? (active ? "In progress" : "Last in progress") : "Pending"
                Label {
                    Text(step.title ?? "Step \(i + 1)").fontWeight(current ? .semibold : .regular)
                    if blocked { Text("Blocked").foregroundStyle(.secondary) }
                } icon: {
                    Image(systemName: done ? "checkmark.circle.fill" : blocked ? "exclamationmark.circle.fill" : current ? "clock.fill" : "clock")
                        .foregroundStyle(done ? Color.green : blocked ? Color.red : current ? Color.accentColor : Color.secondary)
                }.accessibilityValue(state)
            }
        }
        .padding(16).frame(maxWidth: .infinity, alignment: .leading)
        .background(DesignTokens.surfaceCell, in: RoundedRectangle(cornerRadius: 22))
    }
}

struct PhoneLiveShelf: View {
    @Bindable var app: CompanionAppState
    var decision = false
    @Environment(\.liveShelfHeight) private var height

    private var model: LiveShelfModel {
        if app.isDemoMode { return .sample }
        guard !app.isOffline else { return LiveShelfModel([]) }
        let tiles = app.liveFleetTiles.compactMap { tile in
            LiveShelfModel.Lane(thread: .task(tile.taskId), run: tile.runId > 0 ? tile.runId : nil,
                                title: tile.title, project: tile.project,
                                state: tile.state, seen: tile.seen, quiet: tile.isQuietOrOffline, now: tile.now,
                                steps: tile.plan?.items.map { .init($0.text, $0.status) } ?? [],
                                startedAt: tile.startedAt, signalAt: tile.signalAt, endedAt: tile.endedAt)
        }
        let page = app.inbox(.needsYou).value ?? app.inbox(.all).value
        let asks = Set(page?.otherNeeds.compactMap(\.turboThread) ?? [])
        let direct = (app.leadChat.directList ?? []).compactMap { chat -> LiveShelfModel.Lane? in
            let card = ThreadCard(chat, turboPending: asks.contains(chat.id))
            guard card.status == .asking else { return nil }
            return .init(thread: .direct(chat.id), title: chat.title, project: chat.project,
                         now: card.activity, signalAt: chat.live?.signalAt)
        }
        let tasks = (page?.rows ?? []).compactMap { row -> LiveShelfModel.Lane? in
            guard row.kind.isNeedsYou else { return nil }
            return .init(thread: .task(row.id), title: row.title, project: row.project,
                         now: row.need?.line, signalAt: row.need?.at)
        }
        return LiveShelfModel(tiles, waiting: tasks + direct)
    }

    var body: some View {
        LiveShelfView(model, selection: $app.shelfSelection, compact: app.shelfKeyboardUp) { thread in
            let chat = app.leadChat
            switch thread {
            case .task(let id): chat.openThread(.route(.task(id)), from: chat.tab)
            case .direct(let id): chat.openThread(.direct(id), from: chat.tab)
            }
        }
        .environment(\.liveShelfHeight, decision ? height / 2 : height)
        .simultaneousGesture(TapGesture().onEnded { if app.shelfKeyboardUp { dismissKeyboard() } })
    }
}
