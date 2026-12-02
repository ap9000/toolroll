import SwiftUI
import ToolrollCore
import ToolrollSharedUI

public struct FleetPeekCard: View {
    let row: WorkRow
    let tile: LiveFleetTile?

    public init(row: WorkRow, tile: LiveFleetTile?) {
        self.row = row
        self.tile = tile
    }

    private var phaseLabel: String {
        let raw = tile?.role ?? "builder"
        switch raw.lowercased() {
        case "builder": return "Build"
        case "planner": return "Plan"
        case "reviewer": return "Review"
        case "repair": return "Repair"
        case "scout": return "Scout"
        default: return raw.capitalized
        }
    }

    private var nowLine: String {
        if let now = tile?.now?.trimmingCharacters(in: .whitespacesAndNewlines), !now.isEmpty {
            return now
        }
        if let detail = row.detail?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
            return detail
        }
        return row.word.isEmpty ? "Working in worktree…" : row.word
    }

    private var modelLabel: String {
        if let tile {
            return tile.displayAgentLabel
        }
        return "Agent"
    }

    private var isPaused: Bool {
        tile?.isPaused ?? false
    }

    private var isWorking: Bool {
        if let tile { return tile.isWorking }
        return row.status == .running
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 7) {
                if isWorking {
                    ToolrollKineticLoader(provider: tile?.provider ?? "lead", height: 10)
                } else {
                    Circle()
                        .fill(isPaused ? ToolrollPalette.signal : ToolrollPalette.muted)
                        .frame(width: 6.5, height: 6.5)
                }

                Text(phaseLabel)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.signal)
                    .padding(.horizontal, 6.5)
                    .padding(.vertical, 2)
                    .background(ToolrollPalette.signalSoft, in: Capsule())

                Text(modelLabel)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(1)
                    .truncationMode(.middle)

                Spacer(minLength: 4)

                Text(FleetElapsedFormat.string(since: tile?.startedAt, fallback: row.age))
                    .font(.system(size: 10, design: .monospaced))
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
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Now")
                    .font(.system(size: 9.5, weight: .semibold))
                    .textCase(.uppercase)
                    .tracking(0.5)
                    .foregroundStyle(ToolrollPalette.muted)
                Text(nowLine)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.ink.opacity(0.92))
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))

            HStack(spacing: 6) {
                if isPaused {
                    peekMetricPill(icon: "pause.fill", text: "Paused", highlighted: true)
                }
                if let why = tile?.why, !why.isEmpty {
                    peekMetricPill(
                        icon: why == "question" ? "questionmark.circle" : "clock",
                        text: why == "question" ? "Needs answer" : "Quiet",
                        highlighted: true
                    )
                }
                if let helpers = tile?.subagentCount, helpers > 0 {
                    peekMetricPill(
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
                    peekMetricPill(icon: "doc.text", text: delta, highlighted: false)
                }
                Spacer(minLength: 0)
            }
        }
        .padding(12)
        .frame(width: 296, alignment: .leading)
        .background(ToolrollPalette.paper)
    }

    private func peekMetricPill(icon: String, text: String, highlighted: Bool) -> some View {
        HStack(spacing: 4) {
            Image(systemName: icon)
                .font(.system(size: 9, weight: .semibold))
            Text(text)
                .font(.system(size: 10, weight: .medium, design: .monospaced))
                .lineLimit(1)
        }
        .foregroundStyle(highlighted ? ToolrollPalette.signal : ToolrollPalette.muted)
        .padding(.horizontal, 6.5)
        .padding(.vertical, 3)
        .background(highlighted ? ToolrollPalette.signalSoft : ToolrollPalette.raised, in: Capsule())
        .overlay(
            Capsule().strokeBorder(
                highlighted ? ToolrollPalette.signal.opacity(0.28) : ToolrollPalette.line,
                lineWidth: 1
            )
        )
    }
}

public struct LiveFleetView: View {
    @Bindable var store: WorkbenchStore
    @State private var steerDrafts: [String: String] = [:]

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

    private let gridColumns = [
        GridItem(.adaptive(minimum: 320, maximum: 500), spacing: 14, alignment: .top)
    ]

    public var body: some View {
        VStack(spacing: 0) {
            fleetHeader
            HairlineDivider()

            if displayedTiles.isEmpty {
                emptyFleetView
            } else {
                ScrollView {
                    LazyVGrid(columns: gridColumns, spacing: 14) {
                        ForEach(displayedTiles) { tile in
                            LiveFleetCard(
                                store: store,
                                tile: tile,
                                steerDraft: Binding(
                                    get: { steerDrafts[tile.id] ?? "" },
                                    set: { steerDrafts[tile.id] = $0 }
                                ),
                                onSubmitSteer: { note in
                                    let trimmed = note.trimmingCharacters(in: .whitespacesAndNewlines)
                                    guard !trimmed.isEmpty, !tile.taskId.isEmpty else { return }
                                    steerDrafts[tile.id] = ""
                                    Task { await store.steerTask(taskId: tile.taskId, note: trimmed) }
                                }
                            )
                        }
                    }
                    .padding(20)
                }
            }
        }
        .background(ToolrollPalette.ground)
        .task {
            await store.refreshLiveFleet()
        }
    }

    private var fleetHeader: some View {
        HStack(spacing: 10) {
            HStack(spacing: 7) {
                if activeCount > 0 {
                    ToolrollKineticLoader(provider: "lead", height: 11)
                } else {
                    Image(systemName: "square.grid.2x2")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Text("Live Fleet")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
            }

            if activeCount > 0 {
                Text(activeCount == 1 ? "1 active" : "\(activeCount) active")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.signal)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(ToolrollPalette.signalSoft, in: Capsule())
                    .overlay(Capsule().strokeBorder(ToolrollPalette.signal.opacity(0.28), lineWidth: 1))
            }

            if let proj = store.selectedProject, !proj.isEmpty {
                Text(proj)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(ToolrollPalette.raised, in: Capsule())
                    .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
            }

            Spacer()

            Text("⌘⇧L")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(ToolrollPalette.muted.opacity(0.75))

            Button {
                Task { await store.refreshLiveFleet() }
            } label: {
                HStack(spacing: 4) {
                    if store.isLoadingLiveFleet {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 10.5, weight: .semibold))
                    }
                    Text("Refresh")
                        .font(.system(size: 11.5, weight: .medium))
                }
                .foregroundStyle(ToolrollPalette.ink)
                .padding(.horizontal, 10)
                .frame(height: 26)
                .background(ToolrollPalette.raised, in: Capsule())
                .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
            }
            .buttonStyle(.plain)

            Button {
                store.workspaceMode = .workbench
            } label: {
                Text("Done")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.onSignal)
                    .padding(.horizontal, 11)
                    .frame(height: 26)
                    .background(ToolrollPalette.signal, in: Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .background(ToolrollPalette.paper)
    }

    private var emptyFleetView: some View {
        VStack(spacing: 12) {
            Image(systemName: "square.grid.2x2")
                .font(.system(size: 26, weight: .light))
                .foregroundStyle(ToolrollPalette.muted.opacity(0.7))
            Text("No agents in flight")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
            Text("When builds or planners are running, they appear here with live status, helpers, touched files, pause, and steer controls.")
                .font(.system(size: 12.5))
                .foregroundStyle(ToolrollPalette.muted)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 420)
            Button("Back to Home") {
                store.openWorkHome()
            }
            .buttonStyle(KitButtonStyle(.primary, compact: true))
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(32)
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

    private var isWorking: Bool {
        tile.isWorking && !isPaused
    }

    private var stateLabel: String {
        if isPaused { return "Paused" }
        switch tile.state {
        case "working": return "Working"
        case "needs-you": return tile.why == "question" ? "Needs answer" : "Needs you"
        case "done": return "Done"
        case "failed": return "Failed"
        case "stopped": return "Stopped"
        case "parked": return "Parked"
        default: return tile.state.capitalized
        }
    }

    private var stateColor: Color {
        if isPaused || tile.isNeedsYou { return ToolrollPalette.signal }
        switch tile.state {
        case "working": return ToolrollPalette.live
        case "done": return ToolrollPalette.success
        case "failed": return ToolrollPalette.danger
        default: return ToolrollPalette.muted
        }
    }

    private var nowText: String {
        if let now = tile.now?.trimmingCharacters(in: .whitespacesAndNewlines), !now.isEmpty {
            return now
        }
        if let why = tile.why, !why.isEmpty {
            return why == "question" ? "Waiting for your answer." : "Agent has been quiet."
        }
        return isPaused ? "Paused — ready to resume." : "Working in isolated worktree…"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 11) {
            HStack(alignment: .center, spacing: 7) {
                if isWorking {
                    ToolrollKineticLoader(provider: tile.provider, height: 11)
                } else {
                    Circle()
                        .fill(stateColor)
                        .frame(width: 7, height: 7)
                }

                Text(tile.displayAgentLabel)
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)

                Text(tile.role.capitalized)
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(ToolrollPalette.raised, in: Capsule())

                Spacer(minLength: 4)

                Text(FleetElapsedFormat.string(since: tile.startedAt, fallback: ""))
                    .font(.system(size: 10.5, design: .monospaced))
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
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Text(nowText)
                .font(.system(size: 12))
                .foregroundStyle(ToolrollPalette.ink.opacity(0.88))
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))

            HStack(spacing: 6) {
                Text(stateLabel)
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(isPaused || tile.isNeedsYou ? ToolrollPalette.signal : stateColor)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(
                        (isPaused || tile.isNeedsYou) ? ToolrollPalette.signalSoft : ToolrollPalette.raised,
                        in: Capsule()
                    )

                if let helpers = tile.subagentCount, helpers > 0 {
                    HStack(spacing: 4) {
                        Image(systemName: "arrow.turn.down.right")
                            .font(.system(size: 9, weight: .semibold))
                        Text(helpers == 1 ? "1 helper" : "\(helpers) helpers")
                            .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    }
                    .foregroundStyle(ToolrollPalette.signal)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(ToolrollPalette.signalSoft, in: Capsule())
                    .overlay(Capsule().strokeBorder(ToolrollPalette.signal.opacity(0.26), lineWidth: 1))
                }

                if let files = tile.changedFiles, files > 0 {
                    HStack(spacing: 4) {
                        Text("+\(files) \(files == 1 ? "file" : "files")")
                            .font(.system(size: 10, weight: .medium, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.ink)
                        if let ins = tile.insertions, let del = tile.deletions, (ins > 0 || del > 0) {
                            Text("+\(ins)")
                                .font(.system(size: 9.5, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.success)
                            Text("-\(del)")
                                .font(.system(size: 9.5, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.danger)
                        }
                    }
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(ToolrollPalette.raised, in: Capsule())
                    .overlay(Capsule().strokeBorder(ToolrollPalette.line, lineWidth: 1))
                }

                Spacer(minLength: 0)
            }

            if tile.isActive {
                HairlineDivider()

                HStack(spacing: 7) {
                    if let runId = tile.runId, !tile.taskId.isEmpty {
                        Button {
                            Task {
                                if isPaused {
                                    await store.resumeRun(taskId: tile.taskId, runId: runId)
                                } else {
                                    await store.pauseRun(taskId: tile.taskId, runId: runId)
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: isPaused ? "play.fill" : "pause.fill")
                                    .font(.system(size: 9, weight: .semibold))
                                Text(isPaused ? "Resume" : "Pause")
                                    .font(.system(size: 11, weight: .semibold))
                            }
                            .foregroundStyle(isPaused ? ToolrollPalette.onSignal : ToolrollPalette.ink)
                            .padding(.horizontal, 9)
                            .frame(height: 26)
                            .background(
                                isPaused ? ToolrollPalette.signal : ToolrollPalette.raised,
                                in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                    .strokeBorder(isPaused ? Color.clear : ToolrollPalette.line, lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                    }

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
                                .foregroundStyle(canSend ? ToolrollPalette.onSignal : ToolrollPalette.muted)
                                .frame(width: 20, height: 20)
                                .background(
                                    canSend ? ToolrollPalette.signal : ToolrollPalette.raised,
                                    in: Circle()
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(!canSend)
                    }
                    .padding(.leading, 9)
                    .padding(.trailing, 4)
                    .frame(height: 26)
                    .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(ToolrollPalette.inputLine, lineWidth: 1))
                }
            }
        }
        .padding(14)
        .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(
                    (isPaused || tile.isNeedsYou) ? ToolrollPalette.signal.opacity(0.36) : ToolrollPalette.line,
                    lineWidth: 1
                )
        )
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
