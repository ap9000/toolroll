import SwiftUI
import ToolrollCompanionCore

// Several Macs: the switcher on the Work header (and the iPad sidebar), All Macs (read-only counts and what needs you
// on each), and the Macs list in Settings. Every act still happens on one Mac: tapping another Mac's task switches to
// that Mac first, and the task opens there over that Mac's own connection.

/// The Mac on screen. With several, a menu: switch, All Macs, or pair another.
struct MacSwitcherMenu<Label: View>: View {
    let appState: CompanionAppState
    var showAllMacs: () -> Void
    var pairAnother: () -> Void
    @ViewBuilder var label: () -> Label

    var body: some View {
        if appState.hasSeveralMacs {
            Menu {
                Section("Macs") {
                    ForEach(appState.macSummaries) { summary in
                        Button {
                            appState.switchMac(to: summary.id)
                        } label: {
                            if summary.id == appState.activeMacID {
                                SwiftUI.Label(summary.label, systemImage: "checkmark")
                            } else {
                                Text(summary.label)
                            }
                            Text(MacWords.line(summary))
                        }
                        .accessibilityLabel("\(summary.label), \(MacWords.line(summary))")
                    }
                }
                Button(action: showAllMacs) { SwiftUI.Label("All Macs", systemImage: "square.stack") }
                Divider()
                Button(action: pairAnother) { SwiftUI.Label("Pair another Mac", systemImage: "plus") }
            } label: {
                label()
            }
            .accessibilityHint("Switch Macs")
        } else {
            label()
        }
    }
}

enum MacWords {
    /// "2 need you · 1 running", "Nothing waiting", "Can't reach", "Removed this iPhone".
    static func line(_ summary: CompanionMacSummary) -> String {
        switch summary.reach {
        case .refused: return "Removed this \(CompanionDeviceName.current)"
        case .unreachable where summary.savedAt == nil: return "Can't reach"
        case .unknown where summary.savedAt == nil: return "Not read yet"
        default: break
        }
        var parts: [String] = []
        if summary.needsCount > 0 { parts.append(summary.needsCount == 1 ? "1 needs you" : "\(summary.needsCount) need you") }
        if summary.runningCount > 0 { parts.append("\(summary.runningCount) running") }
        return parts.isEmpty ? "Nothing waiting" : parts.joined(separator: " · ")
    }

    /// The whole list in a few words: "3 need you on 2 Macs".
    static func total(_ summaries: [CompanionMacSummary]) -> String {
        let needs = summaries.reduce(0) { $0 + $1.needsCount }
        let macs = summaries.count
        if needs == 0 { return "Nothing waiting on \(macs) Macs" }
        return needs == 1 ? "1 needs you on \(macs) Macs" : "\(needs) need you on \(macs) Macs"
    }
}

/// Every paired Mac's counts and what needs you there, from what this iPhone last read (read-only). Tapping a task
/// switches to its Mac and opens it there.
struct AllMacsView: View {
    let appState: CompanionAppState
    /// Called after a tap moved to another Mac (a sheet closes itself).
    var onLeave: () -> Void = {}

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                Text(MacWords.total(appState.macSummaries))
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .padding(.horizontal, 2)
                ForEach(appState.macSummaries) { summary in
                    MacSummaryCard(summary: summary, isActive: summary.id == appState.activeMacID) { route in
                        appState.switchMac(to: summary.id, then: route)
                        onLeave()
                    }
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 12)
            .padding(.bottom, 28)
            .frame(maxWidth: 760)
            .frame(maxWidth: .infinity)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .navigationTitle("All Macs")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { appState.refreshOtherMacs(force: true) }
        .task { appState.refreshOtherMacs() }
    }
}

private struct MacSummaryCard: View {
    let summary: CompanionMacSummary
    let isActive: Bool
    /// Switch to this Mac, then open the route (nil: just switch).
    let open: (CompanionSystemRoute?) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                open(nil)
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "laptopcomputer")
                        .font(.body)
                        .foregroundStyle(ToolrollTheme.ink)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(summary.label)
                            .font(.headline)
                            .foregroundStyle(ToolrollTheme.ink)
                            .lineLimit(1)
                        Text(detail)
                            .font(.footnote)
                            .foregroundStyle(summary.reach == .refused ? ToolrollTheme.danger : ToolrollTheme.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    if summary.needsCount > 0 { Text("\(summary.needsCount)").font(.footnote).foregroundStyle(.secondary) }
                    Image(systemName: isActive ? "checkmark" : "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.subtle)
                        .accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityLabel("\(summary.label), \(detail)")
            .accessibilityHint(isActive ? "On screen" : "Switch to this Mac")

            if !summary.needs.isEmpty || !summary.otherNeeds.isEmpty {
                VStack(spacing: 8) {
                    ForEach(summary.needs) { row in
                        Button {
                            open(.task(row.id))
                        } label: {
                            WorkRowCard(row: row, steps: nil, diff: nil, offline: summary.reach != .reachable && !isActive)
                        }
                        .buttonStyle(.plain)
                        .hoverEffect(.lift)
                    }
                    ForEach(summary.otherNeeds) { need in
                        NeedOnlyRow(need: need)
                    }
                }
            }
        }
        .padding(14)
        .card()
    }

    private var detail: String {
        var words = MacWords.line(summary)
        if let saved = summary.savedAt, summary.reach != .refused {
            words += " · " + (summary.reach == .unreachable ? "Saved " : "Updated ") + RelativeTime.ago(saved)
        }
        return words
    }
}

/// Settings → Macs: every paired Mac (tap to show it), remove one, or pair another.
struct MacsSettingsRows: View {
    let appState: CompanionAppState
    /// The Mac on screen's own status line ("Connected", "Can't reach").
    let activeStatus: String
    let activeStatusColor: Color
    var onSwitched: () -> Void
    var onPairAnother: () -> Void
    @State private var removing: PairedMac?
    @State private var busy: String?

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(appState.macs.enumerated()), id: \.element.id) { index, mac in
                if index > 0 { Divider().overlay(ToolrollTheme.hairline).padding(.leading, 52) }
                row(mac)
            }
            Divider().overlay(ToolrollTheme.hairline)
            Button(action: onPairAnother) {
                HStack(spacing: 12) {
                    Image(systemName: "plus")
                        .font(.body.weight(.medium))
                        .frame(width: 24)
                        .foregroundStyle(ToolrollTheme.ink)
                    Text("Pair another Mac")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(ToolrollTheme.ink)
                    Spacer()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .disabled(!CompanionPairingStore.canPairMore(appState.macs.count))
        }
        .confirmationDialog(
            removing.map { "Remove \($0.displayLabel)?" } ?? "",
            isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
            titleVisibility: .visible,
            presenting: removing
        ) { mac in
            Button("Remove", role: .destructive) {
                busy = mac.id
                Task {
                    await appState.removeMac(mac.id)
                    busy = nil
                }
            }
        } message: { _ in
            Text("This \(CompanionDeviceName.current) forgets that Mac's keys, saved work and drafts. Your other Macs stay paired.")
        }
    }

    private func row(_ mac: PairedMac) -> some View {
        let isActive = mac.id == appState.activeMacID
        let summary = appState.macSummaries.first { $0.id == mac.id }
        return HStack(spacing: 12) {
            Button {
                guard !isActive else { return }
                appState.switchMac(to: mac.id)
                onSwitched()
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "laptopcomputer")
                        .font(.title3)
                        .frame(width: 24)
                        .foregroundStyle(ToolrollTheme.ink)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(mac.displayLabel)
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(ToolrollTheme.ink)
                            .lineLimit(1)
                        Text(isActive ? activeStatus : summary.map(MacWords.line) ?? "")
                            .font(.footnote)
                            .foregroundStyle(isActive ? activeStatusColor : ToolrollTheme.muted)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    if isActive {
                        Image(systemName: "checkmark")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.ink)
                            .accessibilityHidden(true)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(isActive ? .isSelected : [])
            .accessibilityHint(isActive ? "" : "Show this Mac")
            if appState.macs.count > 1 {
                if busy == mac.id {
                    ProgressView().accessibilityLabel("Removing")
                } else {
                    Menu {
                        Button("Remove from this \(CompanionDeviceName.current)…", role: .destructive) { removing = mac }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.body)
                            .foregroundStyle(ToolrollTheme.muted)
                            .frame(width: 36, height: 36)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("More for \(mac.displayLabel)")
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .hoverEffect(.highlight)
    }
}

extension CompanionPairingStore {
    nonisolated static func canPairMore(_ count: Int) -> Bool { count < maxMacs }
}
