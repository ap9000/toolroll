import SwiftUI
import ToolrollCore
import struct ToolrollShared.SessionUsage
import ToolrollSharedUI

public struct FleetPeekCard: View {
    let row: WorkRow
    let tile: LiveFleetTile?

    public init(row: WorkRow, tile: LiveFleetTile?) {
        self.row = row
        self.tile = tile
    }

    private var modelLabel: String {
        if let tile {
            return tile.displayAgentLabel
        }
        return "Agent"
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                if let tile {
                    FleetStatus(tile: tile)
                } else {
                    StatusChip(tone: row.displayTone, label: row.status == .running ? "Task running" : row.word)
                }
                Text(modelLabel)
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(tile?.modelChange == nil ? 1 : nil)
                    .truncationMode(.middle)

                Spacer(minLength: 4)

                Text(FleetElapsedFormat.string(since: tile?.endedAt ?? tile?.startedAt, fallback: row.age))
                    .font(.system(size: 10))
                    .foregroundStyle(ToolrollPalette.muted)
            }

            VStack(alignment: .leading, spacing: 3) {
                Text(row.title)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)

                if let project = tile?.project ?? row.project, !project.isEmpty {
                    Text(project)
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                }
            }

            if let overlap = tile?.current?.fileOverlap ?? row.fileOverlap {
                Text(verbatim: overlap).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if let line = tile?.activityText ?? (tile == nil ? row.detail : nil) {
                Text(verbatim: line)
                    .textSelection(.enabled)
                    .font(.callout)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack(spacing: 6) {
                if let helpers = tile?.subagentCount, helpers > 0 {
                    peekMetric(
                        icon: "arrow.turn.down.right",
                        text: helpers == 1 ? "1 helper" : "\(helpers) helpers",
                        highlighted: true
                    )
                }
                if let files = tile?.changedFiles, files > 0 {
                    let delta: String = {
                        if let ins = tile?.insertions, let del = tile?.deletions, (ins > 0 || del > 0) {
                            return "+\(ins) -\(del) · \(files) \(files == 1 ? "file" : "files")"
                        }
                        return "+\(files) \(files == 1 ? "file" : "files")"
                    }()
                    peekMetric(icon: "doc.text", text: delta, highlighted: false)
                }
                Spacer(minLength: 0)
            }
        }
        .padding(12)
        .frame(width: 296, alignment: .leading)
        .background(ToolrollPalette.paper)
    }

    private func peekMetric(icon: String, text: String, highlighted: Bool) -> some View {
        HStack(spacing: 4) {
            Image(systemName: icon)
                .font(.system(size: 9, weight: .semibold))
            Text(text)
                .font(.system(size: 10, weight: .medium))
                .lineLimit(1)
        }
        .foregroundStyle(highlighted ? ToolrollPalette.tint : ToolrollPalette.muted)
    }
}

public struct LiveFleetView: View {
    @Bindable var store: WorkbenchStore

    public init(store: WorkbenchStore) {
        self.store = store
    }

    private var displayedTiles: [LiveFleetTile] {
        var combined: [LiveFleetTile] = []
        var seenTaskIds: Set<String> = []

        for tile in store.liveFleetTiles {
            if let proj = store.selectedProject, !proj.isEmpty, tile.project != proj {
                continue
            }
            combined.append(tile)
            if !tile.taskId.isEmpty {
                seenTaskIds.insert(tile.taskId)
            }
        }

        for row in store.runningRows where !seenTaskIds.contains(row.id) {
            if let proj = store.selectedProject, !proj.isEmpty, row.project != proj {
                continue
            }
            combined.append(
                LiveFleetTile(
                    runId: nil,
                    tileId: "row-\(row.id)",
                    taskId: row.id,
                    title: row.title,
                    project: row.project,
                    role: "builder",
                    provider: "agent",
                    model: nil,
                    state: "working",
                    now: row.detail ?? row.word,
                    startedAt: nil,
                    local: true
                )
            )
        }

        return combined
    }

    private var activeCount: Int {
        displayedTiles.filter(\.isActive).count
    }

    private var usageScope: String? {
        guard !store.activeProfile.isDemo, displayedTiles.contains(where: { $0.isActive && $0.local == true && $0.runId != nil }) else { return nil }
        return "\(store.activeProfile.origin)\u{0}\(store.activeProfile.account)"
    }

    private let gridColumns = [
        GridItem(.adaptive(minimum: 320, maximum: 500), spacing: 14, alignment: .top)
    ]

    public var body: some View {
        VStack(spacing: 0) {
            fleetHeader
            HairlineDivider()

            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if !displayedTiles.isEmpty {
                        LazyVGrid(columns: gridColumns, spacing: 14) {
                            ForEach(displayedTiles) { tile in
                                LiveFleetCard(
                                    store: store,
                                    tile: tile,
                                    steerDraft: Binding(
                                        get: { store.chats.fleetNotes[tile.id] ?? "" },
                                        set: { store.chats.fleetNotes[tile.id] = $0 }
                                    ),
                                    onSubmitSteer: { note in
                                        let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
                                        guard !trimmed.isEmpty, !tile.taskId.isEmpty else { return }
                                        let sender = store.sender, chats = sender.chats
                                        store.act {
                                            chats.fleetNotes[tile.id] = ""
                                            let sent = await store.steerTask(taskId: tile.taskId, note: trimmed, from: sender)
                                            if !sent, chats.fleetNotes[tile.id] == "" { chats.fleetNotes[tile.id] = trimmed }
                                        }
                                    }
                                )
                            }
                        }
                    } else {
                        emptyFleetView
                    }

                    installedAgentsOverview
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .topLeading)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(ToolrollPalette.ground)
        .watchSessionUsage(scope: usageScope) {
            guard let client = store.client else { return [:] }
            await store.refreshLiveFleet(usage: true)
            guard store.client === client else { return [:] }
            var readings: [Int: SessionUsage] = [:]
            for tile in store.usageTiles where tile.isActive {
                if let run = tile.runId { readings[run] = tile.usage }
            }
            return readings
        }
        .task(id: store.client.map(ObjectIdentifier.init)) {
            await store.refreshLiveFleet(pushed: true)
        }
    }

    private var fleetHeader: some View {
        HStack(spacing: 10) {
            Text("Agents")
                .font(DesignTokens.typeTitle2)
                .foregroundStyle(ToolrollPalette.ink)
                .accessibilityAddTraits(.isHeader)

            if activeCount > 0 {
                StatusChip(tone: .running, label: "\(activeCount) active")
            }

            if let project = store.selectedProject {
                HStack(spacing: 5) {
                    Text(project)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(1)
                    Button {
                        store.selectedProject = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 8.5, weight: .bold))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)
                    .help("Show all projects")
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(ToolrollPalette.field, in: Capsule())
            }

            Spacer()

            Button {
                Task { await store.refreshLiveFleet(pushed: true) }
            } label: {
                Label("Refresh", systemImage: "arrow.clockwise")
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))
            .disabled(store.isLoadingLiveFleet)

            Button {
                store.showSettings(.agents)
            } label: {
                Label("Configure", systemImage: "slider.horizontal.3")
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))

            Button {
                store.isNewTaskSheetOpen = true
            } label: {
                Label("New task", systemImage: "plus")
            }
            .buttonStyle(KitButtonStyle(.primary, compact: true))
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
    }

    @ViewBuilder private var emptyFleetView: some View {
        if store.isLoadingLiveFleet {
            HStack(spacing: 10) {
                ProgressView().controlSize(.small)
                Text("Checking active runs…")
                    .font(.callout)
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(18)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                    .strokeBorder(ToolrollPalette.line.opacity(0.45), lineWidth: 0.75)
            }
        } else if store.liveFleetUnavailable {
            HStack(spacing: 12) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.system(size: 16))
                    .foregroundStyle(ToolrollPalette.warning)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Couldn’t load live runs")
                        .font(.callout.weight(.semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                    Text("Check your connection, then refresh.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Spacer()
                Button("Refresh") { Task { await store.refreshLiveFleet(pushed: true) } }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
            .padding(16)
            .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                    .strokeBorder(ToolrollPalette.line.opacity(0.45), lineWidth: 0.75)
            }
        } else {
            HStack(spacing: 14) {
                Image(systemName: Vocabulary.Symbols.agents)
                    .font(.system(size: 20))
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 38, height: 38)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                VStack(alignment: .leading, spacing: 3) {
                    Text("No agents working right now")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                    Text(store.selectedProject.map { "Nothing active in \($0)." } ?? "Start a task, swarm, or direct chat to see live agent runs here.")
                        .font(.callout)
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Spacer(minLength: 12)
                if store.selectedProject != nil {
                    Button("All projects") { store.selectedProject = nil }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
                Button("Start work") { store.isNewTaskSheetOpen = true }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
            }
            .padding(16)
            .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                    .strokeBorder(ToolrollPalette.line.opacity(0.45), lineWidth: 0.75)
            }
        }
    }

    @ViewBuilder private var installedAgentsOverview: some View {
        let installed = store.agentsRead.agents.filter { $0.ready || $0.state != "not-installed" }
        if !installed.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Available on this Mac")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                    Spacer()
                    Button("Manage in Settings") { store.showSettings(.agents) }
                        .buttonStyle(.plain)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(ToolrollPalette.tint)
                }

                LazyVGrid(columns: [GridItem(.adaptive(minimum: 220, maximum: 340), spacing: 10)], spacing: 10) {
                    ForEach(installed) { agent in
                        let isReady = agent.ready || agent.state == "signed-in"
                        HStack(spacing: 10) {
                            ProviderBrandGlyph(provider: agent.id, size: 22)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(agent.id == "antigravity" ? "Antigravity (Gemini)" : agent.name)
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(ToolrollPalette.ink)
                                    .lineLimit(1)
                                Text(isReady ? (agent.how?.capitalized ?? "Ready") : (agent.chat?.mark?.capitalized ?? "Needs setup"))
                                    .font(.system(size: 11))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 6)
                            StatusGlyph(tone: isReady ? .finished : .needs, size: 14)
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                                .strokeBorder(ToolrollPalette.line.opacity(0.45), lineWidth: 0.75)
                        }
                        .contentShape(Rectangle())
                        .onTapGesture { store.showSettings(.agents) }
                    }
                }
            }
        }
    }
}

private struct LiveFleetCard: View {
    @Bindable var store: WorkbenchStore
    let tile: LiveFleetTile
    @Binding var steerDraft: String
    let onSubmitSteer: (String) -> Void

    private var isPaused: Bool {
        if let runId = tile.runId {
            return store.isRunPaused(runId: runId)
        }
        return tile.isPaused
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(alignment: .center, spacing: 7) {
                ProviderBrandGlyph(provider: tile.provider, size: 24)
                Text(tile.displayAgentLabel)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(tile.modelChange == nil ? 1 : nil)
                    .truncationMode(.middle)

                Text(tile.role.capitalized)
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)

                Spacer(minLength: 4)

                Text(FleetElapsedFormat.string(since: tile.endedAt ?? tile.startedAt, fallback: "Time unknown"))
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)

                Button {
                    guard !tile.taskId.isEmpty else { return }
                    Task { await store.selectTask(tile.taskId) }
                } label: {
                    Image(systemName: "arrow.up.left.and.arrow.down.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                        .frame(width: 24, height: 24)
                        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .buttonStyle(.plain)
                .help("Open in Task Cockpit")
            }

            Button {
                guard !tile.taskId.isEmpty else { return }
                Task { await store.selectTask(tile.taskId) }
            } label: {
                VStack(alignment: .leading, spacing: 3) {
                    Text(tile.title.isEmpty ? tile.taskId : tile.title)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    if let project = tile.project, !project.isEmpty {
                        Text(project)
                            .font(.system(size: 11))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            FleetStatus(tile: tile)
            if let line = tile.activityText {
                Text(verbatim: line)
                    .textSelection(.enabled)
                    .font(.callout)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if tile.isActive { SessionUsageLabel(run: tile.runId) }
            if let overlap = tile.current?.fileOverlap ?? (tile.runId == nil ? store.runningRows.first(where: { $0.id == tile.taskId })?.fileOverlap : nil) {
                Text(verbatim: overlap).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if let plan = tile.current?.plan, !plan.items.isEmpty {
                LivePlanDisclosure(checklist: plan, provider: tile.provider, paused: isPaused, asking: tile.isNeedsYou)
            }
            HStack(spacing: 8) {
                if let helpers = tile.subagentCount, helpers > 0 {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.turn.down.right")
                            .font(.system(size: 9, weight: .semibold))
                        Text(helpers == 1 ? "1 helper" : "\(helpers) helpers")
                            .font(.system(size: 10, weight: .semibold))
                    }
                    .foregroundStyle(ToolrollPalette.tint)
                }

                if let files = tile.changedFiles, files > 0 {
                    HStack(spacing: 4) {
                        Text("+\(files) \(files == 1 ? "file" : "files")")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(ToolrollPalette.ink)
                        if let ins = tile.insertions, let del = tile.deletions, (ins > 0 || del > 0) {
                            Text("+\(ins)")
                                .font(.system(size: 9.5))
                                .foregroundStyle(ToolrollPalette.isThemed ? ToolrollPalette.muted : ToolrollPalette.success)
                            Text("-\(del)")
                                .font(.system(size: 9.5))
                                .foregroundStyle(ToolrollPalette.isThemed ? ToolrollPalette.muted : ToolrollPalette.danger)
                        }
                    }
                }

                Spacer(minLength: 0)
            }

            if tile.isActive, tile.canSteer != false || tile.pause != false {
                HairlineDivider()

                HStack(spacing: 7) {
                    if tile.pause != false, let runId = tile.runId, !tile.taskId.isEmpty {
                        Button {
                            Task { [sender = store.sender] in
                                if isPaused {
                                    await store.resumeRun(taskId: tile.taskId, runId: runId, from: sender)
                                } else {
                                    await store.pauseRun(taskId: tile.taskId, runId: runId, from: sender)
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: isPaused ? "play.fill" : "pause.fill")
                                    .font(.system(size: 9, weight: .semibold))
                                Text(isPaused ? "Resume" : "Pause")
                                    .font(.body.weight(.semibold))
                            }
                            .foregroundStyle(isPaused ? ToolrollPalette.onTint : ToolrollPalette.ink)
                            .padding(.horizontal, 9)
                            .frame(height: 26)
                            .background(
                                isPaused ? ToolrollPalette.tint : ToolrollPalette.raised,
                                in: Capsule()
                            )
                        }
                        .buttonStyle(.plain)
                    }

                    if tile.canSteer != false {
                        HStack(spacing: 5) {
                            TextField("Steer…", text: $steerDraft)
                                .textFieldStyle(.plain)
                                .font(.system(size: 11.5))
                                .foregroundStyle(ToolrollPalette.ink)
                                .onSubmit {
                                    onSubmitSteer(steerDraft)
                                }

                            let canSend = !steerDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                            Button {
                                onSubmitSteer(steerDraft)
                            } label: {
                                Image(systemName: "arrow.up")
                                    .font(.system(size: 9.5, weight: .bold))
                                    .foregroundStyle(canSend ? ToolrollPalette.onTint : ToolrollPalette.muted)
                                    .frame(width: 20, height: 20)
                                    .background(
                                        canSend ? ToolrollPalette.tint : ToolrollPalette.raised,
                                        in: Circle()
                                    )
                            }
                            .buttonStyle(.plain)
                            .disabled(!canSend)
                        }
                        .padding(.leading, 9)
                        .padding(.trailing, 4)
                        .frame(height: 26)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                    }
                }
            }
        }
        .padding(14)
        .background(ToolrollPalette.card, in: RoundedRectangle(cornerRadius: 10))
    }
}

@MainActor
private enum FleetElapsedFormat {
    private static let isoWithFraction: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoPlain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    static func string(since raw: String?, fallback: String) -> String {
        guard let raw, !raw.isEmpty,
              let date = isoWithFraction.date(from: raw) ?? isoPlain.date(from: raw)
        else {
            return fallback
        }
        let secs = max(0, Int(Date().timeIntervalSince(date)))
        if secs < 60 { return "\(secs)s" }
        if secs < 3600 { return "\(secs / 60)m" }
        return "\(secs / 3600)h \((secs % 3600) / 60)m"
    }
}

private struct FleetStatus: View {
    let tile: LiveFleetTile

    var body: some View {
        if let label = tile.statusLabel {
            StatusChip(tone: tile.statusTone, label: label)
        }
    }
}

struct LivePlanDisclosure: View {
    let checklist: OverviewChecklist
    var provider: String?
    var paused = false
    var asking = false
    var startsOpen = false

    var body: some View {
        let agent = AgentChatProvider(rawValue: provider?.lowercased() ?? "")
        PlanProgress(checklist.items.map { PlanProgress.Step(text: $0.text, status: $0.status) },
                     agent: agent.isBuiltIn ? agent.displayName : nil, asking: asking, paused: paused, startsOpen: startsOpen)
    }
}
