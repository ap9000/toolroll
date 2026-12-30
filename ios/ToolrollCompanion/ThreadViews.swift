import enum ToolrollShared.HomeSample
import SwiftUI
import ToolrollCompanionCore
import enum ToolrollShared.HostBadgePolicy
import class ToolrollShared.LiveRead
import class ToolrollShared.ScrollPauseGate
import enum ToolrollShared.RepoPill
import enum ToolrollShared.ThreadBucket
import ToolrollSharedUI
import struct ToolrollShared.SessionUsage
import struct ToolrollShared.LiveShelfModel

extension View {
    @MainActor func runningUsage(_ app: CompanionAppState, visible: Bool) -> some View {
        let scope = visible && !app.isOffline && !app.isDemoMode && app.hasActiveLocalRun ? app.chatScope : nil
        return watchSessionUsage(scope: scope) {
            guard !app.scrollGate.isScrolling else {
                var readings: [Int: SessionUsage] = [:]
                for tile in app.usageTiles where tile.isActive { readings[tile.runId] = tile.usage }
                return readings
            }
            await app.loadLiveFleet(usage: true)
            guard scope == app.chatScope else { return [:] }
            var readings: [Int: SessionUsage] = [:]
            for tile in app.usageTiles where tile.isActive { readings[tile.runId] = tile.usage }
            return readings
        }
    }
}

struct LiveThreadCard: View, Equatable {
    let card: ThreadCard
    var defaultHost: String? = nil
    var offline = false
    var stale = false
    var selecting = false
    let open: () -> Void
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.card == rhs.card
            && lhs.defaultHost == rhs.defaultHost
            && lhs.offline == rhs.offline
            && lhs.stale == rhs.stale
            && lhs.selecting == rhs.selecting
    }

    var body: some View {
        let _ = {
            #if DEBUG
            DebugScrollBenchMetrics.recordRedraw("LiveThreadCard")
            #endif
        }()
        let label = ThreadCardLabel(card: card, defaultHost: defaultHost, offline: offline, stale: stale,
                                    dynamicTypeSize: dynamicTypeSize, selecting: selecting).equatable()
        if selecting {
            label
        } else {
            Button(action: open) { label }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityHint("Open thread")
        }
    }
}

private struct ThreadCardLabel: View, Equatable {
    let card: ThreadCard
    let defaultHost: String?
    let offline: Bool
    var stale = false
    let dynamicTypeSize: DynamicTypeSize
    var selecting = false

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.card == rhs.card
            && lhs.defaultHost == rhs.defaultHost
            && lhs.offline == rhs.offline
            && lhs.stale == rhs.stale
            && lhs.dynamicTypeSize == rhs.dynamicTypeSize && lhs.selecting == rhs.selecting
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
                        .font(.subheadline.weight(card.isUnread ? .semibold : .regular))
                        .foregroundStyle(card.seen == true ? DesignTokens.textSecondaryOpaque : ToolrollTheme.ink)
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
            if !selecting {
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityValue(card.isUnread ? "Unread" : "")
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
    @State private var selection = ThreadPicker()
    @State private var showArchived = false
    @State private var restoreFailure: String?
    private var phone: Bool { !sidebar && UIDevice.current.userInterfaceIdiom == .phone }
    @State private var expandedBuckets: Set<ThreadBucket> = [.needsYou, .running, .waiting]
    @State private var threadsReload = LiveRead()
    private var page: Loadable<InboxPage> { app.inbox(.all) }
    private struct GroupedThreads {
        var rowsByBucket: [ThreadBucket: [ThreadCard]] = [:]
        var countsByBucket: [ThreadBucket: Int] = [:]
        var directFallbacks: [String: (summary: DirectChatSummary, turboPending: Bool)] = [:]
        var taskFallbacks: [String: WorkRow] = [:]
        var isEmpty: Bool { countsByBucket.values.allSatisfy { $0 == 0 } }
    }

    private var groupedThreads: GroupedThreads {
        var out = GroupedThreads()
        let asking = Set(page.value?.otherNeeds.compactMap(\.turboThread) ?? [])
        for item in chat.directLayoutList ?? [] {
            let turbo = asking.contains(item.id)
            let status: ThreadStatus = turbo ? .asking : item.threadStatus
            if showArchived {
                if app.lists["direct:" + item.id] == .archived {
                    out.countsByBucket[.settled, default: 0] += 1
                    out.rowsByBucket[.settled, default: []].append(ThreadCard(item, turboPending: turbo))
                    out.directFallbacks[item.id] = (item, turbo)
                }
            } else if !phone || app.archiveVisibility.showsChat(item.id, status: status, lists: app.lists) {
                let bucket: ThreadBucket = status == .unknown ? .running : status.group.bucket
                out.countsByBucket[bucket, default: 0] += 1
                if expandedBuckets.contains(bucket) {
                    out.rowsByBucket[bucket, default: []].append(ThreadCard(item, turboPending: turbo))
                    out.directFallbacks[item.id] = (item, turbo)
                }
            }
        }
        if showArchived { return out }
        let legacy = app.macFeatures?.contains(DirectChat.liveFeature) != true
        let overrides = app.liveFleetBucketOverrides
        for row in page.value?.rows ?? [] where legacy || row.threadAgent != nil || row.kind == .running || row.kind == .queued {
            if phone && (app.archiveVisibility.pending.contains("task:" + row.id) ||
                          (app.usesDemoData && app.lists["task:" + row.id].hidden)) { continue }
            var bucket: ThreadBucket
            switch row.kind {
            case .decide, .review, .unblock, .stopped, .failed:
                bucket = .needsYou
            case .running:
                bucket = .running
            case .queued:
                bucket = .waiting
            case .ready, .done:
                bucket = .settled
            }
            if row.kind == .running, let override = overrides[row.id] {
                let afterBuild = ["Checking", "Reviewing"].contains(row.kind.word(for: row))
                if override != .settled || !afterBuild {
                    bucket = override
                }
            }
            out.countsByBucket[bucket, default: 0] += 1
            if expandedBuckets.contains(bucket) {
                out.rowsByBucket[bucket, default: []].append(ThreadCard(row, tile: nil))
                out.taskFallbacks[row.id] = row
            }
        }
        return out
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
            hasDirect: !(chat.directLayoutList?.isEmpty ?? true),
            directListSavedAt: chat.directListSavedAt,
            hasInbox: !(page.value?.rows.isEmpty ?? true),
            inboxUpdatedAt: app.inboxUpdatedAt(.all)
        )
    }

    var body: some View {
        let _ = {
            #if DEBUG
            DebugScrollBenchMetrics.recordRedraw("ThreadsView")
            DebugScrollBenchMetrics.mark("ThreadsView.body")
            #endif
        }()
        NavigationStack(path: Binding(get: { chat.threadPath }, set: { chat.setThreadPath($0) })) {
            let grouped: GroupedThreads = {
                #if DEBUG
                DebugScrollBenchMetrics.withSpan("ThreadsView.grouped") { groupedThreads }
                #else
                groupedThreads
                #endif
            }()
            let title = chat.threadPath.isEmpty ? (showArchived ? "Archived chats" : "Threads") : chat.returnTab.rawValue
            let targets: [ThreadTarget] = selection.active ? ThreadBucket.allCases.filter { expandedBuckets.contains($0) }
                .flatMap { grouped.rowsByBucket[$0] ?? [] }.compactMap { target($0, taskFallbacks: grouped.taskFallbacks) } : []
            ThreadList(picker: selection) {
                Group {
                    if app.isTerminal {
                        ContentUnavailableView {
                            Label(app.pairingFailure.title, systemImage: "exclamationmark.triangle")
                        } description: {
                            Text(app.pairingFailure.body)
                        } actions: {
                            Button("For you") { chat.selectTab(.work) }
                        }
                    } else if app.isOffline && grouped.isEmpty {
                        ContentUnavailableView {
                            Label("Mac unreachable", systemImage: "wifi.slash")
                        } actions: {
                            Button("Try again") { Task { _ = await app.reconnect(quiet: false) } }
                        }
                    } else {
                        if !selection.active && isStale && !grouped.isEmpty {
                            ThreadsStatusRow(
                                offline: app.isOffline,
                                connecting: app.connection == .connecting,
                                updatedAt: snapshotUpdatedAt,
                                onRetry: { Task { await reload() } }
                            )
                        }
                        if !selection.active, !app.isOffline, let problem = chat.directFailure ?? page.failure ?? page.value?.moreFailure {
                            VStack(alignment: .leading) {
                                Text(problem)
                                Button("Try again") { Task { await reload() } }.frame(minHeight: 44)
                            }
                        }
                        if !showArchived, !selection.active, let project = app.workProject {
                            Button("Show tasks outside \(project.name)") { app.workProject = nil }.frame(minHeight: 44)
                        }
                        if showArchived {
                            if let archived = grouped.rowsByBucket[.settled], !archived.isEmpty {
                                ForEach(archived) { card in archivedRow(card, directFallbacks: grouped.directFallbacks) }
                            } else if chat.directLayoutList != nil && chat.directFailure == nil {
                                ContentUnavailableView("No archived chats", systemImage: "archivebox")
                            }
                        } else if grouped.isEmpty && page.value?.next == nil && page.failure == nil && chat.directFailure == nil {
                            if page.phase == .loaded && chat.directLayoutList != nil {
                                ContentUnavailableView("No threads yet", systemImage: "bubble.left.and.bubble.right")
                            } else { ProgressView().frame(maxWidth: .infinity) }
                        }
                        ForEach(showArchived ? [] : ThreadBucket.allCases) { bucket in
                            let count = grouped.countsByBucket[bucket] ?? 0
                            if count > 0 {
                                let rows = grouped.rowsByBucket[bucket] ?? []
                                Section {
                                    if expandedBuckets.contains(bucket) {
                                        ForEach(rows) { card in
                                            threadRow(
                                                card,
                                                taskFallbacks: grouped.taskFallbacks,
                                                directFallbacks: grouped.directFallbacks
                                            )
                                                .listRowInsets(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14))
                                        }
                                    }
                                } header: {
                                    CollapsibleBucketHeader(
                                        title: bucket.rawValue,
                                        count: count,
                                        isExpanded: bucketExpansionBinding(bucket)
                                    )
                                    .textCase(nil)
                                }
                            }
                        }
                        if !selection.active, !showArchived, !app.isOffline, page.value?.next != nil {
                            Button("Load more") { Task { await app.loadMore(.all) } }.frame(minHeight: 44)
                        }
                    }
                }
                .themedRowSurface()
            }
            .listStyle(.insetGrouped)
            .listSectionSpacing(16)
            .themedGroupedSurface()
            .scrollPauseGate(app.scrollGate, surface: "threads")
            .navigationBarTitleDisplayMode(phone ? .inline : .automatic)
            .modifier(ThreadSelectionBars(app: app, picker: selection, title: title, targets: targets))
            .toolbar {
                if !selection.active && !app.isTerminal {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        if showArchived {
                            Button("Done") { showArchived = false }
                        } else {
                            if phone && app.supportsLists {
                                Menu("More", systemImage: "ellipsis") {
                                    Button("Select", systemImage: "checkmark.circle") { selection.enter() }
                                        .disabled(!app.canSelectThreads)
                                    Button("Show archived", systemImage: "archivebox") { showArchived = true }
                                }
                            }
                            Button("Ask Lead", systemImage: "plus") { chat.open(.lead) }
                        }
                    }
                }
            }
            .alert("Couldn’t restore this chat", isPresented: Binding(get: { restoreFailure != nil }, set: { if !$0 { restoreFailure = nil } })) {
                Button("OK", role: .cancel) {}
            } message: { Text(restoreFailure ?? "") }
            .refreshable { await reload() }
            .task(id: "\(chat.tab.rawValue)-\(chat.threadPath.isEmpty)-\(app.refreshTick)-\(phase)-\(app.workProject?.id ?? "")-\(app.connection == .connected)") {
                await loadVisibleThreads()
            }
            .background {
                LiveWorkTickObserver(app: app) {
                    Task { await loadVisibleThreads() }
                }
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
        .environment(\.inThreadsTab, true)
        .discardingLinks()
    }

    private func loadVisibleThreads() async {
        guard phase == .active, chat.tab == .threads, chat.threadPath.isEmpty, !app.isTerminal else { return }
        guard app.isDemoMode || app.connection == .connected else {
            if !app.isOffline { app.startBackgroundReconnect() }
            return
        }
        await threadsReload.request {
            await app.loadInbox(.all, quiet: page.value != nil)
            if !sidebar && !Task.isCancelled { await app.loadLiveFleet() }
        }.value
    }

    private func target(_ card: ThreadCard, taskFallbacks: [String: WorkRow]) -> ThreadTarget? {
        switch card.id {
        case .task(let id): (app.taskBox(id).row ?? taskFallbacks[id]).map(ThreadTarget.task)
        case .direct(let id): .direct(id, archivable: card.status.canArchiveChat)
        }
    }

    @ViewBuilder private func threadRow(
        _ card: ThreadCard,
        taskFallbacks: [String: WorkRow],
        directFallbacks: [String: (summary: DirectChatSummary, turboPending: Bool)]
    ) -> some View {
        if phone {
            let id: String = switch card.id {
            case .task(let task): "task:" + task
            case .direct(let direct): "direct:" + direct
            }
            let eligible: Bool = switch card.id {
            case .task(let task): app.usesDemoData || app.taskBox(task).canArchive
            case .direct: card.status.canArchiveChat
            }
            threadCardView(card, taskFallbacks: taskFallbacks, directFallbacks: directFallbacks, selecting: selection.active)
                .accessibilityIdentifier(id)
                .modifier(HoldToSelect(app: app, enabled: eligible && !selection.active) { selection.enter(id) })
                .tag(id)
                .selectionDisabled(!eligible)
                .opacity(selection.active && !eligible ? 0.5 : 1)
        } else {
            threadCardView(card, taskFallbacks: taskFallbacks, directFallbacks: directFallbacks, selecting: false)
        }
    }

    @ViewBuilder private func threadCardView(
        _ card: ThreadCard,
        taskFallbacks: [String: WorkRow],
        directFallbacks: [String: (summary: DirectChatSummary, turboPending: Bool)],
        selecting: Bool
    ) -> some View {
        switch card.id {
        case .task(let taskId):
            LiveTaskThreadRow(
                app: app,
                taskBox: app.taskBox(taskId),
                fallbackRow: taskFallbacks[taskId],
                fallbackCard: card,
                stale: isStale,
                selecting: selecting,
                open: { open(card) }
            )
        case .direct(let directId):
            if let entry = directFallbacks[directId] {
                LiveDirectThreadRow(
                    box: chat.directItemBox(directId),
                    fallback: entry.summary,
                    turboPending: entry.turboPending,
                    defaultHost: app.workspaceLabel,
                    stale: isStale,
                    selecting: selecting,
                    open: { open(card) }
                )
            } else {
                LiveThreadCard(card: card, defaultHost: app.workspaceLabel, stale: isStale, selecting: selecting) { open(card) }
            }
        }
    }

    @ViewBuilder private func archivedRow(
        _ card: ThreadCard,
        directFallbacks: [String: (summary: DirectChatSummary, turboPending: Bool)]
    ) -> some View {
        if case .direct(let id) = card.id {
            let key = "direct:" + id
            Group {
                if let entry = directFallbacks[id] {
                    LiveDirectThreadRow(
                        box: chat.directItemBox(id),
                        fallback: entry.summary,
                        turboPending: entry.turboPending,
                        defaultHost: app.workspaceLabel,
                        stale: isStale,
                        open: { open(card) }
                    )
                } else {
                    LiveThreadCard(card: card, defaultHost: app.workspaceLabel, stale: isStale) { open(card) }
                }
            }
                .accessibilityIdentifier(key)
                .listRowInsets(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14))
                .swipeActions(edge: .trailing) {
                    if app.canRunActions && app.supportsLists {
                        Button("Restore", systemImage: "arrow.uturn.backward") {
                            let scope = app.canvasSession
                            Task {
                                guard scope == app.canvasSession else { return }
                                do {
                                    try await app.setListItem(key, to: .normal)
                                    if scope == app.canvasSession { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
                                } catch {
                                    if scope == app.canvasSession { restoreFailure = (error as? CompanionRPCError)?.message ?? loadFailureMessage(error) }
                                }
                            }
                        }
                        .tint(.blue)
                    }
                }
        }
    }

    private func open(_ card: ThreadCard) {
        guard !selection.active else { return }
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
        if phone { await app.loadLists() }
        await app.loadInbox(.all, quiet: page.value != nil)
        await app.loadLiveFleet(afterAction: true)
        await chat.readDirectList(pushed: true)
    }
}

/// Per-direct-chat row observer: subscribes only to this thread's `DirectChatItemBox` so live
/// activity updates redraw only this row and never the enclosing `ThreadsView` or `WorkInboxView`.
/// The card is not wrapped in `.equatable()`: inside a selectable `List` that wrapper clears a held row's tick.
/// Its label is compared instead.
struct LiveDirectThreadRow: View {
    let box: DirectChatItemBox
    let fallback: DirectChatSummary
    var turboPending = false
    var defaultHost: String? = nil
    var offline = false
    var stale = false
    var selecting = false
    let open: () -> Void

    var body: some View {
        let item = box.summary ?? fallback
        LiveThreadCard(
            card: ThreadCard(item, turboPending: turboPending),
            defaultHost: defaultHost,
            offline: offline,
            stale: stale,
            selecting: selecting,
            open: open
        )
    }
}

/// Per-task thread row observer: subscribes only to this task's `TaskItemBox` so live updates to
/// a running build redraw only that row, not the entire `ThreadsView` list.
private struct LiveTaskThreadRow: View {
    let app: CompanionAppState
    let taskBox: TaskItemBox
    let fallbackRow: WorkRow?
    let fallbackCard: ThreadCard
    let stale: Bool
    let selecting: Bool
    let open: () -> Void

    var body: some View {
        let card: ThreadCard = if let row = taskBox.row ?? fallbackRow {
            ThreadCard(row, tile: taskBox.liveTile)
        } else {
            fallbackCard
        }
        LiveThreadCard(card: card, defaultHost: app.workspaceLabel, stale: stale, selecting: selecting, open: open)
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

struct PhoneLiveShelf: View, Equatable {
    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.app === rhs.app && lhs.decision == rhs.decision && lhs.folded == rhs.folded
    }

    let app: CompanionAppState
    var decision = false
    /// A page that asks for something keeps its own shelf, closed until it's opened here. So does every page at the
    /// accessibility text sizes, where an open shelf leaves only a line or two of the page itself.
    var folded = false
    @State private var own = LiveShelfModel.Selection(expanded: false, resting: false)
    @Environment(\.liveShelfHeight) private var height
    @Environment(\.dynamicTypeSize) private var typeSize

    var feed: LiveShelfModel { app.shelfFeed.model { model } }

    private var model: LiveShelfModel {
        if app.isDemoMode, let sample = HomeSample.current { return sample.shelf }
        if app.isDemoMode { return app.demoShelfSeen ? .sampleSeen : .sample }
        guard !app.isOffline else { return LiveShelfModel([]) }
        let direct = app.leadChat.shelfLanes(asking: app.shelfAsks)
        return LiveShelfModel(app.shelfTiles, fallback: app.shelfTasks + direct)
    }

    var body: some View {
        LiveShelfView(feed, selection: folded || typeSize.isAccessibilitySize ? $own : Bindable(app).shelfSelection, compact: app.shelfKeyboardUp,
                      dismissInput: { dismissKeyboard() }, resizing: { app.shelfResizing = $0 }) { thread in
            let chat = app.leadChat
            switch thread {
            case .task(let id): chat.openThread(.route(.task(id)), from: chat.tab)
            case .direct(let id): chat.openThread(.direct(id), from: chat.tab)
            }
        }
        .environment(\.liveShelfHeight, decision ? height / 2 : height)
        .onAppear { app.shelfHosts += 1 }
        .onDisappear { app.shelfHosts = max(0, app.shelfHosts - 1) }
    }
}
