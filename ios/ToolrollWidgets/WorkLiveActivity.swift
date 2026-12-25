import ActivityKit
import SwiftUI
import ToolrollCompanionCore
import WidgetKit

/// Running work and what needs you, on the Lock Screen and in the Dynamic Island. A tap opens the task (what needs you
/// first); nothing is decided from here. The app or the paired Mac updates it. After 15 minutes without an update it shows as stale.
struct WorkLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: ToolrollWorkAttributes.self) { context in
            LockScreenActivityView(label: context.state.workspaceLabel, state: context.state, stale: context.isStale)
                .activityBackgroundTint(WidgetPalette.paper)
                .activitySystemActionForegroundColor(WidgetPalette.ink)
                .widgetURL(context.state.route.url)
        } dynamicIsland: { context in
            let state = context.state
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    IslandCount(value: state.needsCount, word: state.needsCount == 1 ? "needs you" : "need you", tint: WidgetPalette.islandInk)
                        .padding(.leading, 4)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    IslandCount(value: state.runningCount, word: "running", tint: WidgetPalette.islandInfo, plus: state.runningMore)
                        .padding(.trailing, 4)
                }
                DynamicIslandExpandedRegion(.center) {
                    Text(state.workspaceLabel)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(WidgetPalette.islandMuted)
                        .lineLimit(1)
                        .privacySensitive()
                }
                DynamicIslandExpandedRegion(.bottom) {
                    HStack(spacing: 8) {
                        MiniMark(size: 18, onDark: true)
                        Text(topLine(state))
                            .font(.system(size: 14, weight: .medium))
                            .foregroundStyle(WidgetPalette.islandInk)
                            .lineLimit(1)
                            .privacySensitive()
                        Spacer(minLength: 4)
                        if context.isStale {
                            Text("Open to refresh")
                                .font(.caption2)
                                .foregroundStyle(WidgetPalette.islandMuted)
                        }
                    }
                    .padding(.horizontal, 4)
                    .padding(.top, 4)
                }
            } compactLeading: {
                HStack(spacing: 3) {
                    Image(systemName: "tray.full").font(.system(size: 11, weight: .semibold))
                    Text("\(state.needsCount)").font(.system(size: 13, weight: .semibold)).monospacedDigit()
                }
                .foregroundStyle(WidgetPalette.islandInk)
                .padding(.leading, 2)
            } compactTrailing: {
                HStack(spacing: 4) {
                    Circle().fill(WidgetPalette.islandInfo).frame(width: 6, height: 6)
                    Text("\(state.runningCount)\(state.runningMore ? "+" : "")").font(.system(size: 13, weight: .semibold)).monospacedDigit()
                }
                .foregroundStyle(WidgetPalette.islandInk)
                .padding(.trailing, 2)
            } minimal: {
                if state.needsCount > 0 {
                    Text("\(state.needsCount)").font(.system(size: 13, weight: .semibold)).foregroundStyle(WidgetPalette.islandInk)
                } else {
                    Circle().fill(WidgetPalette.islandInfo).frame(width: 7, height: 7)
                }
            }
            .widgetURL(state.route.url)
            .keylineTint(WidgetPalette.islandInfo)
        }
    }
}

/// The second line: the top task's title (titles on), else its state when that adds something, else what a tap does.
private func topLine(_ state: CompanionActivityContent) -> String {
    if let title = state.topTitle { return title }
    if let status = state.topStatus, !status.localizedCaseInsensitiveContains("needs you") { return "Next: \(status)" }
    return "Tap to open in Toolroll"
}

private struct IslandCount: View {
    let value: Int
    let word: String
    let tint: Color
    var plus = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("\(value)\(plus ? "+" : "")")
                .font(.system(size: 26, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(tint)
            Text(word)
                .font(.caption2.weight(.medium))
                .foregroundStyle(WidgetPalette.islandMuted)
        }
    }
}

struct LockScreenActivityView: View {
    let label: String
    let state: CompanionActivityContent
    let stale: Bool

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            MiniMark(size: 30)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 10) {
                    Text(CompanionGlanceWords.needsHeadline(state.needsCount))
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(WidgetPalette.ink)
                    HStack(spacing: 4) {
                        Circle().fill(WidgetPalette.info).frame(width: 6, height: 6)
                        Text(CompanionGlanceWords.runningHeadline(state.runningCount, more: state.runningMore))
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(WidgetPalette.body)
                    }
                }
                Text(topLine(state))
                    .font(.system(size: 13))
                    .foregroundStyle(WidgetPalette.muted)
                    .lineLimit(1)
                    .privacySensitive()
            }
            Spacer(minLength: 6)
            VStack(alignment: .trailing, spacing: 2) {
                if stale {
                    Text("Open to refresh")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(WidgetPalette.muted)
                } else {
                    Text(state.updatedAt, style: .time)
                        .font(.caption2)
                        .monospacedDigit()
                        .foregroundStyle(WidgetPalette.muted)
                }
                Text(label)
                    .font(.caption2)
                    .foregroundStyle(WidgetPalette.muted)
                    .lineLimit(1)
                    .privacySensitive()
            }
            .frame(maxWidth: 90, alignment: .trailing)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
    }
}
