import SwiftUI
import ToolrollCompanionCore
import struct ToolrollShared.HelperShelf
import struct ToolrollShared.WatchActivity
import struct ToolrollShared.WatchEntry
import class ToolrollShared.WatchCache
import ToolrollSharedUI
import UIKit

/// Target identity for inspecting spawned subagents of a live or finished task run.
struct SubagentsTarget: Identifiable, Hashable {
    let taskId: String
    let run: Int
    let title: String
    let provider: String?
    let startedAt: Date?

    var id: String { "\(taskId)#\(run)" }
}

/// Dedicated, Paseo/T3-Code-inspired live inspector for spawned subagents and child fleet runs.
/// Opens in one tap from Threads rows or Task Detail without forcing a full-screen terminal switch.
struct SubagentsInspectorSheet: View {
    let appState: CompanionAppState
    let target: SubagentsTarget
    var onOpenTask: (() -> Void)? = nil
    var onWatchFullRun: ((Int, String, String) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollAppearance) private var appearance
    @Environment(\.toolrollThemeColors) private var colors

    @State private var entries: [WatchEntry] = []
    @State private var loading = true
    @State private var isLive = true
    @State private var failure: String?
    @State private var expandedHelpers: Set<Int> = []
    @State private var didAutoExpand = false
    @State private var copiedStepID: UUID?
    @State private var reloadTick = 0
    @State private var helperCache = WatchCache<WatchEntry, HelperShelf>(HelperShelf.init(entries:live:))

    private var tile: LiveFleetTile? {
        appState.runBox(target.run).tile ?? appState.liveTile(for: target.taskId)
    }

    private var childFleetTiles: [LiveFleetTile] {
        let all = appState.liveFleetTiles
        var descendantRunIDs: Set<Int> = [target.run]
        var expanded = true
        while expanded {
            expanded = false
            for candidate in all where candidate.runId != target.run && !descendantRunIDs.contains(candidate.runId) {
                if let parent = candidate.parentRun, descendantRunIDs.contains(parent) {
                    descendantRunIDs.insert(candidate.runId)
                    expanded = true
                }
            }
        }
        descendantRunIDs.remove(target.run)
        return all.filter { candidate in
            guard candidate.runId != target.run else { return false }
            if descendantRunIDs.contains(candidate.runId) { return true }
            return candidate.parentRun == nil && candidate.rootId == target.taskId && candidate.taskId != target.taskId
        }
    }

    private var shelf: HelperShelf {
        helperCache.value(entries, live: isLive && tile?.endedAt == nil)
    }

    private var orderedHelpers: [HelperShelf.Helper] {
        let rank: (WatchActivity.Status) -> Int = { status in
            switch status {
            case .failed: 0
            case .working: 1
            case .stopped: 2
            case .finished: 3
            }
        }
        return shelf.helpers.enumerated().sorted { a, b in
            let ra = rank(a.element.status), rb = rank(b.element.status)
            return ra != rb ? ra < rb : a.offset < b.offset
        }.map(\.element)
    }

    private var activeCount: Int {
        shelf.helpers.filter { $0.status == .working }.count
            + childFleetTiles.filter { $0.isActive && $0.state != "needs-you" && $0.state != "paused" }.count
    }

    private var waitingCount: Int {
        childFleetTiles.filter { $0.state == "needs-you" }.count
    }

    private var pausedCount: Int {
        childFleetTiles.filter { $0.state == "paused" }.count
    }

    private var failedCount: Int {
        shelf.helpers.filter { $0.status == .failed }.count
            + childFleetTiles.filter { $0.state == "failed" }.count
    }

    private var stoppedCount: Int {
        shelf.helpers.filter { $0.status == .stopped }.count
            + childFleetTiles.filter { $0.state == "stopped" }.count
    }

    private var completedCount: Int {
        shelf.helpers.filter { $0.status == .finished }.count
            + childFleetTiles.filter { $0.state == "done" }.count
    }

    private func nestingDepth(for helper: HelperShelf.Helper) -> Int {
        var depth = 0
        var via = helper.via
        var visited: Set<Int> = [helper.id]
        while let parentID = via, depth < 3 {
            depth += 1
            guard visited.insert(parentID).inserted,
                  let parent = shelf.helpers.first(where: { $0.id == parentID }) else { break }
            via = parent.via
        }
        return depth
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: DesignTokens.spaceLg) {
                    summaryCard

                    if let failure, !shelf.helpers.isEmpty || !childFleetTiles.isEmpty {
                        updatesPausedBanner(failure)
                    }

                    if !childFleetTiles.isEmpty {
                        childRunsSection
                    }

                    if loading && shelf.helpers.isEmpty && childFleetTiles.isEmpty {
                        SubagentsListSkeleton(count: 3)
                    } else if let failure, shelf.helpers.isEmpty && childFleetTiles.isEmpty {
                        failureCard(failure)
                    } else if shelf.helpers.isEmpty && childFleetTiles.isEmpty {
                        emptyCard
                    } else if !shelf.helpers.isEmpty {
                        helpersSection
                    }
                }
                .padding(.horizontal, DesignTokens.phoneGutter)
                .padding(.vertical, DesignTokens.spaceMd)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .phoneTitle("Subagents")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
        }
        .themedSheetBackground()
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .task(id: "\(appState.chatScope ?? "")#\(target.id)#\(reloadTick)") {
            await streamSubagents()
        }
        .onChange(of: shelf.helpers.map(\.id)) { _, ids in
            guard !didAutoExpand, !ids.isEmpty else { return }
            didAutoExpand = true
            // Prioritize failures immediately, or expand automatically when there is only one helper.
            if let failed = orderedHelpers.first(where: { $0.status == .failed }) {
                expandedHelpers.insert(failed.id)
            } else if shelf.helpers.count == 1, let only = shelf.helpers.first {
                expandedHelpers.insert(only.id)
            }
        }
    }

    // MARK: - Summary Header

    private var summaryCard: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 10) {
                ZStack {
                    RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous)
                        .fill(ToolrollTheme.raised)
                        .frame(width: 34, height: 34)
                    AgentMark(id: target.provider ?? tile?.provider, size: 20)
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: target.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.ink)
                        .lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 6) {
                        if activeCount > 0 {
                            ActiveWorkRing(size: 11, lineWidth: 1.5, color: DesignTokens.statusWorking)
                        }
                        if !summaryStatusLine.isEmpty {
                            Text(summaryStatusLine)
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(summaryStatusColor)
                                .lineLimit(2)
                        } else if loading, let reported = tile?.subagentCount, reported > 0 {
                            Text(reported == 1 ? "1 subagent" : "\(reported) subagents")
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.muted)
                        }
                        if let start = target.startedAt ?? RelativeTime.date(tile?.startedAt),
                           isLive && tile?.endedAt == nil {
                            Spacer(minLength: 4)
                            LiveElapsedLabel(since: start, showRing: false, color: ToolrollTheme.muted)
                        }
                    }
                }
            }

            HStack(spacing: 8) {
                if let onWatchFullRun {
                    Button {
                        dismiss()
                        onWatchFullRun(target.run, target.taskId, target.title)
                    } label: {
                        Label("Watch full run", systemImage: "waveform.path.ecg")
                            .font(.footnote.weight(.semibold))
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(ThemeButtonStyle(.secondary, compact: true))
                    .accessibilityIdentifier("subagents.watchRun")
                }
                if let onOpenTask {
                    Button {
                        dismiss()
                        onOpenTask()
                    } label: {
                        Label("Open thread", systemImage: "arrow.up.right.square")
                            .font(.footnote.weight(.semibold))
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(ThemeButtonStyle(.secondary, compact: true))
                    .accessibilityIdentifier("subagents.openThread")
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(radius: DesignTokens.Radius.card)
    }

    private var summaryStatusLine: String {
        var parts: [String] = []
        if activeCount > 0 { parts.append("\(activeCount) working") }
        if waitingCount > 0 { parts.append("\(waitingCount) needs you") }
        if pausedCount > 0 { parts.append("\(pausedCount) paused") }
        if failedCount > 0 { parts.append("\(failedCount) failed") }
        if stoppedCount > 0 { parts.append("\(stoppedCount) stopped") }
        if completedCount > 0 { parts.append("\(completedCount) done") }
        return parts.joined(separator: " · ")
    }

    private var summaryStatusColor: Color {
        if failedCount > 0 { return DesignTokens.textFailed }
        if waitingCount > 0 { return DesignTokens.textNeeds }
        if activeCount > 0 { return DesignTokens.textWorking }
        if stoppedCount > 0 && completedCount == 0 { return ToolrollTheme.muted }
        return DesignTokens.textDone
    }

    private func updatesPausedBanner(_ message: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.footnote)
                .foregroundStyle(DesignTokens.statusFailed)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text("Updates paused")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                Text(verbatim: message)
                    .font(.caption)
                    .foregroundStyle(ToolrollTheme.muted)
                    .lineLimit(2)
            }
            Spacer(minLength: 6)
            Button("Retry") { reloadTick += 1 }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(appearance.tintText)
                .frame(minHeight: DesignTokens.targetTouch)
                .buttonStyle(.plain)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .card(radius: DesignTokens.Radius.card)
    }

    // MARK: - Child Fleet Runs

    private var childRunsSection: some View {
        LazyVStack(alignment: .leading, spacing: 8) {
            SectionLabel("Spawned runs")
            ForEach(childFleetTiles) { child in
                Button {
                    if let onWatchFullRun, child.runId > 0 {
                        dismiss()
                        onWatchFullRun(child.runId, child.taskId, child.title.isEmpty ? "Subagent #\(child.runId)" : child.title)
                    }
                } label: {
                    HStack(alignment: .center, spacing: 10) {
                        ZStack {
                            RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous)
                                .fill(ToolrollTheme.raised)
                                .frame(width: 30, height: 30)
                            AgentMark(id: child.provider, size: 17)
                        }
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(verbatim: child.title.isEmpty ? child.role.capitalized : child.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(ToolrollTheme.ink)
                                    .lineLimit(1)
                                Spacer(minLength: 4)
                                if child.isActive && child.state != "needs-you" && child.state != "paused",
                                   let started = RelativeTime.date(child.startedAt) {
                                    LiveElapsedLabel(since: started, showRing: true, color: ToolrollTheme.muted)
                                } else {
                                    childStateBadge(child.state)
                                }
                            }
                            if let line = child.watchLine ?? child.agentLabel {
                                Text(verbatim: line)
                                    .font(.footnote)
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .lineLimit(2)
                            }
                            if child.changedFiles > 0 {
                                HStack(spacing: 6) {
                                    if let ins = child.insertions, let del = child.deletions, (ins > 0 || del > 0) {
                                        Text("+\(ins)").font(.caption.monospaced().weight(.medium)).foregroundStyle(DesignTokens.diffAdded)
                                        Text("-\(del)").font(.caption.monospaced().weight(.medium)).foregroundStyle(DesignTokens.diffRemoved)
                                    }
                                    Text(child.changedFiles == 1 ? "1 file" : "\(child.changedFiles) files")
                                        .font(.caption)
                                        .foregroundStyle(ToolrollTheme.muted)
                                }
                            }
                        }
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.tertiary)
                            .accessibilityHidden(true)
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .card(radius: DesignTokens.Radius.card)
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func childStateBadge(_ state: String) -> some View {
        let (label, color): (String, Color) = switch state {
        case "done": ("Done", DesignTokens.textDone)
        case "failed": ("Failed", DesignTokens.textFailed)
        case "stopped": ("Stopped", ToolrollTheme.muted)
        case "needs-you": ("Needs you", DesignTokens.textNeeds)
        default: (state.capitalized, DesignTokens.textWorking)
        }
        return Text(label)
            .font(.caption.weight(.medium))
            .foregroundStyle(color)
    }

    // MARK: - Subagent Stream Tree

    private var helpersSection: some View {
        LazyVStack(alignment: .leading, spacing: 10) {
            SectionLabel(shelf.helpers.count == 1 ? "1 subagent" : "\(shelf.helpers.count) subagents")
            ForEach(orderedHelpers) { helper in
                helperCard(helper)
            }
        }
    }

    private func helperCard(_ helper: HelperShelf.Helper) -> some View {
        let expanded = expandedHelpers.contains(helper.id)
        let depth = nestingDepth(for: helper)
        return HStack(alignment: .top, spacing: 0) {
            if depth > 0 {
                ForEach(0..<depth, id: \.self) { _ in
                    RoundedRectangle(cornerRadius: 1)
                        .fill(DesignTokens.separator)
                        .frame(width: 2)
                        .padding(.leading, 8)
                        .padding(.trailing, 8)
                        .padding(.vertical, 6)
                }
            }
            VStack(alignment: .leading, spacing: 0) {
                Button {
                    withAnimation(ToolrollMotion.quick(reduceMotion: reduceMotion)) {
                        if expanded { expandedHelpers.remove(helper.id) }
                        else { expandedHelpers.insert(helper.id) }
                    }
                } label: {
                    HStack(alignment: .center, spacing: 10) {
                        statusMark(helper.status)
                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(verbatim: helper.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(ToolrollTheme.ink)
                                    .lineLimit(expanded ? nil : 1)
                                Spacer(minLength: 4)
                                if !helper.rows.isEmpty {
                                    Text("\(helper.rows.count)")
                                        .font(.caption.monospacedDigit().weight(.medium))
                                        .foregroundStyle(ToolrollTheme.muted)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(ToolrollTheme.raised, in: Capsule())
                                }
                            }
                            if !expanded, let latest = helper.latestLine {
                                Text(verbatim: latest)
                                    .font(.footnote)
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .lineLimit(2)
                            }
                        }
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                            .accessibilityHidden(true)
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("subagents.helper.\(helper.id)")
                .accessibilityValue(expanded ? "Expanded" : "Collapsed")

                if expanded {
                    Divider()
                        .overlay(DesignTokens.separator)
                        .padding(.horizontal, 14)
                    helperSteps(helper)
                        .padding(14)
                        .transition(.opacity)
                }
            }
            .card(radius: DesignTokens.Radius.card)
        }
    }

    private func helperSteps(_ helper: HelperShelf.Helper) -> some View {
        LazyVStack(alignment: .leading, spacing: 10) {
            if helper.rows.isEmpty {
                Text(helper.status == .working ? "Waiting for subagent steps…" : "No steps recorded.")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
            } else {
                ForEach(helper.rows) { item in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            if let status = item.status {
                                smallStatusMark(status)
                            } else {
                                Circle()
                                    .fill(ToolrollTheme.muted.opacity(0.45))
                                    .frame(width: 6, height: 6)
                                    .padding(.leading, 4)
                            }
                            VStack(alignment: .leading, spacing: 3) {
                                if let author = item.record.kind.author {
                                    Text(verbatim: author)
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(appearance.tintText)
                                }
                                Text(verbatim: item.text)
                                    .font(.footnote)
                                    .foregroundStyle(ToolrollTheme.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            Spacer(minLength: 4)
                        }
                        if !item.lines.isEmpty {
                            let joined = item.lines.joined(separator: "\n")
                            VStack(alignment: .leading, spacing: 6) {
                                ScrollView(.horizontal, showsIndicators: false) {
                                    Text(verbatim: joined)
                                        .font(DesignTokens.typeMono)
                                        .foregroundStyle(ToolrollTheme.terminalInk)
                                        .textSelection(.enabled)
                                }
                                HStack {
                                    Spacer()
                                    Button {
                                        UIPasteboard.general.string = joined
                                        copiedStepID = item.id
                                    } label: {
                                        Label(copiedStepID == item.id ? "Copied" : "Copy",
                                              systemImage: copiedStepID == item.id ? "checkmark" : "doc.on.doc")
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(ToolrollTheme.terminalMuted)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(10)
                            .background(ToolrollTheme.terminalBg, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                            .padding(.leading, 22)
                        }
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    @ViewBuilder
    private func statusMark(_ status: WatchActivity.Status) -> some View {
        switch status {
        case .working:
            ActiveWorkRing(size: 18, lineWidth: 2, color: DesignTokens.statusWorking)
                .frame(width: 22, height: 22)
                .accessibilityLabel("Working")
        case .finished:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 18))
                .foregroundStyle(DesignTokens.statusDone)
                .frame(width: 22, height: 22)
                .accessibilityLabel("Finished")
        case .failed:
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 17))
                .foregroundStyle(DesignTokens.statusFailed)
                .frame(width: 22, height: 22)
                .accessibilityLabel("Failed")
        case .stopped:
            Image(systemName: "stop.circle.fill")
                .font(.system(size: 18))
                .foregroundStyle(ToolrollTheme.muted)
                .frame(width: 22, height: 22)
                .accessibilityLabel("Stopped")
        }
    }

    @ViewBuilder
    private func smallStatusMark(_ status: WatchActivity.Status) -> some View {
        switch status {
        case .working:
            ActiveWorkRing(size: 12, lineWidth: 1.5, color: DesignTokens.statusWorking)
                .frame(width: 14, height: 14)
        case .finished:
            Image(systemName: "checkmark.circle.fill")
                .font(.caption)
                .foregroundStyle(DesignTokens.statusDone)
                .frame(width: 14)
        case .failed:
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.caption)
                .foregroundStyle(DesignTokens.statusFailed)
                .frame(width: 14)
        case .stopped:
            Image(systemName: "stop.circle")
                .font(.caption)
                .foregroundStyle(ToolrollTheme.muted)
                .frame(width: 14)
        }
    }

    private func failureCard(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Couldn’t load subagents", systemImage: "exclamationmark.triangle")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
            Text(verbatim: message)
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
            Button("Try again") { reloadTick += 1 }
                .buttonStyle(ThemeButtonStyle(.secondary, compact: true))
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(radius: DesignTokens.Radius.card)
    }

    private var emptyCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label("No subagent steps yet", systemImage: "person.2")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
            Text(isLive ? "Subagents will appear here as soon as the agent delegates work." : "This run finished without recorded subagent activity.")
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(radius: DesignTokens.Radius.card)
    }

    // MARK: - Live Stream

    private func streamSubagents() async {
        loading = true
        failure = nil
        do {
            try Task.checkCancellation()
            let opened = try await appState.openWatch(run: target.run, file: .sub)
            try Task.checkCancellation()
            entries = opened.records.map { WatchEntry($0) }
            isLive = opened.live && tile?.endedAt == nil
            loading = false
            for try await record in opened.stream {
                try Task.checkCancellation()
                WatchEntry.appendHelper(record, to: &entries, limit: 600)
                if record.kind == .over { isLive = false }
            }
            isLive = false
        } catch {
            guard !Task.isCancelled else { return }
            loading = false
            // Preserve last known `isLive` state so unfinished helpers aren't misclassified as stopped during a disconnect.
            failure = loadFailureMessage(error)
        }
    }
}

/// Compact inline card shown inside `TaskDetailView` when a run has spawned subagents.
struct InlineSubagentsCard: View {
    let subagentCount: Int
    let childTiles: [LiveFleetTile]
    let isLive: Bool
    let open: () -> Void

    private var activeChildCount: Int {
        childTiles.filter(\.isActive).count
    }

    private var totalCount: Int {
        max(subagentCount, childTiles.count)
    }

    var body: some View {
        Button(action: open) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 10) {
                    if isLive && (activeChildCount > 0 || subagentCount > 0) {
                        ActiveWorkRing(size: 16, lineWidth: 1.8, color: DesignTokens.statusWorking)
                            .frame(width: 22, height: 22)
                    } else {
                        Image(systemName: "person.2.fill")
                            .font(.subheadline)
                            .foregroundStyle(DesignTokens.textWorking)
                            .frame(width: 22, height: 22)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(totalCount == 1 ? "1 spawned subagent" : "\(totalCount) spawned subagents")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.ink)
                        if let latest = childTiles.first?.watchLine ?? childTiles.first?.title, !latest.isEmpty {
                            Text(verbatim: latest)
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.muted)
                                .lineLimit(1)
                        } else {
                            Text(isLive ? "Tap to inspect live work" : "Tap to review subagent steps")
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.muted)
                        }
                    }
                    Spacer(minLength: 6)
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .card(radius: DesignTokens.Radius.card)
        .accessibilityIdentifier("task.subagents.card")
    }
}
