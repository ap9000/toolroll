import Foundation

public enum PaletteAction: Sendable, Equatable {
    case selectTask(taskId: String)
    case handOff(taskId: String, person: String)
    case promoteCandidate(taskId: String, candidateId: String)
    case openCandidatePr(taskId: String, candidateId: String)
    case openTerminal(taskId: String, program: String)
    case releaseTerminalControl
    case openInBrowser(taskId: String)
    case pingApproval(taskId: String)
    case switchInspectorTab(String)
    case toggleInspector
    case switchProfile(name: String)
    case openSettings
    case openPairWorkspace
    case refreshAll
    case openRoadmap
    case newRoadmapItem
    case turnRoadmapItemIntoTask(itemId: String)
    case filterRoadmap
    case toggleRoadmapLayout
    case selectRoadmapItem(itemId: String)
    case openDecideDeck
    case splitPaneRight
    case splitPaneDown
    case zoomPane
    case closePane
    case focusNextPane
    case focusPreviousPane
    case movePaneNext
    case movePanePrevious
}

public enum PaletteGroup: String, CaseIterable, Sendable {
    case task = "Current task"
    case results = "Results"
    case terminal = "Terminal"
    case pane = "Pane"
    case people = "People"
    case view = "Inspector"
    case decisions = "Decisions"
    case workspace = "Workspace"
    case tasks = "Tasks"
    case roadmap = "Roadmap"
}

public struct PaletteItem: Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let subtitle: String
    public let group: PaletteGroup
    public let shortcutHint: String?
    public let action: PaletteAction
    public let priority: Int

    public init(
        id: String,
        title: StaticString,
        subtitle: String,
        group: PaletteGroup,
        shortcutHint: String? = nil,
        action: PaletteAction,
        priority: Int = 0
    ) {
        self.id = id
        self.title = title.description
        self.subtitle = subtitle
        self.group = group
        self.shortcutHint = shortcutHint
        self.action = action
        self.priority = priority
    }
}

public enum CommandPaletteEngine {
    public static func buildItems(
        rows: [WorkRow],
        selectedTaskId: String?,
        presence: PresenceSnapshot,
        candidates: [HandoffCandidate],
        profiles: [ConnectionProfile],
        activeProfileName: String?,
        terminalControlling: Bool,
        roadmapCards: [RoadmapCard] = [],
        selectedRoadmapItemId: String? = nil,
        roadmapCanEdit: Bool = true,
        decideDeckEnabled: Bool = false,
        decideDeckCount: Int = 0,
        showSessionInfo: Bool = false
    ) -> [PaletteItem] {
        var items: [PaletteItem] = []

        if let taskId = selectedTaskId {
            let task = rows.first { $0.id == taskId }?.title ?? taskId
            for cand in candidates {
                let result = "\(cand.author) · \(cand.id.prefix(12))"
                if cand.promotedAt == nil && !cand.stale {
                    items.append(PaletteItem(
                        id: "promote-\(cand.id)",
                        title: "Apply result",
                        subtitle: cand.note.isEmpty ? result : "\(result) · \(cand.note)",
                        group: .results,
                        action: .promoteCandidate(taskId: taskId, candidateId: cand.id),
                        priority: 95
                    ))
                }
                if cand.canOpenPr {
                    items.append(PaletteItem(
                        id: "open-pr-\(cand.id)",
                        title: "Open pull request",
                        subtitle: "Push changes by \(result)",
                        group: .results,
                        action: .openCandidatePr(taskId: taskId, candidateId: cand.id),
                        priority: 96
                    ))
                }
            }

            items.append(PaletteItem(
                id: "term-shell-\(taskId)",
                title: "Open terminal",
                subtitle: "Shell · \(task)",
                group: .terminal,
                action: .openTerminal(taskId: taskId, program: "shell"),
                priority: 90
            ))
            items.append(PaletteItem(
                id: "term-claude-\(taskId)",
                title: "Open Claude in terminal",
                subtitle: task,
                group: .terminal,
                action: .openTerminal(taskId: taskId, program: "claude"),
                priority: 82
            ))
            if terminalControlling {
                items.append(PaletteItem(
                    id: "term-release",
                    title: "Give up terminal control",
                    subtitle: "Let a teammate take over",
                    group: .terminal,
                    action: .releaseTerminalControl,
                    priority: 80
                ))
            }

            for teammate in presence.accounts {
                let label = teammate == presence.me ? "\(teammate) (you)" : teammate
                items.append(PaletteItem(
                    id: "handoff-\(taskId)-\(teammate)",
                    title: "Hand off task",
                    subtitle: "To \(label) · \(task)",
                    group: .people,
                    action: .handOff(taskId: taskId, person: teammate),
                    priority: 75
                ))
            }

            items.append(PaletteItem(
                id: "browser-\(taskId)",
                title: "Open task in browser",
                subtitle: task,
                group: .task,
                shortcutHint: "⌘O",
                action: .openInBrowser(taskId: taskId),
                priority: 70
            ))
            items.append(PaletteItem(
                id: "ping-\(taskId)",
                title: "Ask on iPhone for approval",
                subtitle: "Notify your iPhone and browser",
                group: .task,
                action: .pingApproval(taskId: taskId),
                priority: 68
            ))
        }

        items.append(PaletteItem(
            id: "inspector-terminal",
            title: "Show terminal",
            subtitle: "",
            group: .view,
            action: .switchInspectorTab("terminal"),
            priority: 60
        ))
        items.append(PaletteItem(
            id: "inspector-diff",
            title: "Show changes",
            subtitle: "",
            group: .view,
            action: .switchInspectorTab("diff"),
            priority: 60
        ))
        items.append(PaletteItem(
            id: "inspector-lead",
            title: "Show Lead chat",
            subtitle: "",
            group: .view,
            shortcutHint: "⌘L",
            action: .switchInspectorTab("lead"),
            priority: 60
        ))
        if showSessionInfo {
            items.append(PaletteItem(
                id: "inspector-session", title: "Show session info", subtitle: "", group: .view,
                shortcutHint: "⌥⌘I", action: .switchInspectorTab("session"), priority: 60
            ))
        }
        items.append(PaletteItem(
            id: "toggle-inspector",
            title: "Show or hide inspector",
            subtitle: "",
            group: .view,
            action: .toggleInspector,
            priority: 58
        ))
        items.append(PaletteItem(
            id: "open-roadmap",
            title: "Open roadmap",
            subtitle: "See planned work across projects",
            group: .roadmap,
            action: .openRoadmap,
            priority: 66
        ))
        if roadmapCanEdit {
            items.append(PaletteItem(
                id: "new-roadmap-item",
                title: "Add roadmap item",
                subtitle: "Choose a project, priority and labels",
                group: .roadmap,
                shortcutHint: "c",
                action: .newRoadmapItem,
                priority: 84
            ))
        }
        if let itemId = selectedRoadmapItemId, roadmapCanEdit {
            items.append(PaletteItem(
                id: "promote-roadmap-\(itemId)",
                title: "Turn roadmap item into a task",
                subtitle: roadmapCards.first { $0.id == itemId }?.title ?? itemId,
                group: .roadmap,
                shortcutHint: "t",
                action: .turnRoadmapItemIntoTask(itemId: itemId),
                priority: 94
            ))
        }
        items.append(PaletteItem(
            id: "filter-roadmap",
            title: "Filter roadmap",
            subtitle: "By column, priority, project or label",
            group: .roadmap,
            shortcutHint: "f",
            action: .filterRoadmap,
            priority: 64
        ))
        items.append(PaletteItem(
            id: "toggle-roadmap-layout",
            title: "Switch roadmap layout",
            subtitle: "Show a board or a list",
            group: .roadmap,
            action: .toggleRoadmapLayout,
            priority: 63
        ))
        if decideDeckEnabled {
            items.append(PaletteItem(
                id: "open-decide-deck",
                title: "Swipe to decide",
                subtitle: decideDeckCount == 0 ? "Deck clear" : "\(decideDeckCount) waiting on you",
                group: .decisions,
                action: .openDecideDeck,
                priority: decideDeckCount > 0 ? 92 : 62
            ))
        }

        items.append(PaletteItem(
            id: "pane-split-right",
            title: "Split pane right",
            subtitle: "Open another pane beside the focused pane",
            group: .pane,
            shortcutHint: "⌘D",
            action: .splitPaneRight,
            priority: 66
        ))
        items.append(PaletteItem(
            id: "pane-split-down",
            title: "Split pane down",
            subtitle: "Open another pane below the focused pane",
            group: .pane,
            shortcutHint: "⌘⇧D",
            action: .splitPaneDown,
            priority: 65
        ))
        items.append(PaletteItem(
            id: "pane-zoom",
            title: "Zoom pane",
            subtitle: "Expand or restore the focused pane",
            group: .pane,
            shortcutHint: "⌥⌘Z",
            action: .zoomPane,
            priority: 64
        ))
        items.append(PaletteItem(
            id: "pane-close",
            title: "Close pane",
            subtitle: "Close the focused split pane",
            group: .pane,
            shortcutHint: "⌘⇧W",
            action: .closePane,
            priority: 63
        ))
        items.append(PaletteItem(
            id: "pane-focus-next",
            title: "Focus next pane",
            subtitle: "Move focus to the next pane",
            group: .pane,
            shortcutHint: "⌥⌘]",
            action: .focusNextPane,
            priority: 62
        ))
        items.append(PaletteItem(
            id: "pane-focus-prev",
            title: "Focus previous pane",
            subtitle: "Move focus to the previous pane",
            group: .pane,
            shortcutHint: "⌥⌘[",
            action: .focusPreviousPane,
            priority: 61
        ))
        items.append(PaletteItem(
            id: "pane-move-next",
            title: "Move pane forward",
            subtitle: "Swap the focused pane with the next pane",
            group: .pane,
            shortcutHint: "⌃⌥⌘]",
            action: .movePaneNext,
            priority: 60
        ))
        items.append(PaletteItem(
            id: "pane-move-prev",
            title: "Move pane backward",
            subtitle: "Swap the focused pane with the previous pane",
            group: .pane,
            shortcutHint: "⌃⌥⌘[",
            action: .movePanePrevious,
            priority: 59
        ))

        items.append(PaletteItem(
            id: "refresh-all",
            title: "Refresh workspace",
            subtitle: "Reload tasks, people and changes",
            group: .workspace,
            shortcutHint: "⌘R",
            action: .refreshAll,
            priority: 55
        ))
        items.append(PaletteItem(
            id: "settings",
            title: "Open Settings",
            subtitle: "General, appearance, agents, keyboard, notifications and account",
            group: .workspace,
            shortcutHint: "⌘,",
            action: .openSettings,
            priority: 54
        ))
        items.append(PaletteItem(
            id: "pair-workspace",
            title: "Connect to a remote server",
            subtitle: "Pair in your browser or use an API token",
            group: .workspace,
            shortcutHint: "⌘⇧P",
            action: .openPairWorkspace,
            priority: 52
        ))

        for profile in profiles where profile.name != activeProfileName {
            items.append(PaletteItem(
                id: "profile-\(profile.name)",
                title: "Switch workspace",
                subtitle: "\(profile.displayTitle) · \(profile.account) @ \(profile.origin)",
                group: .workspace,
                action: .switchProfile(name: profile.name),
                priority: 50
            ))
        }

        for row in rows {
            let statusLabel = row.word.isEmpty ? row.status.rawValue : row.word
            let proj = row.project ?? "workspace"
            items.append(PaletteItem(
                id: "task-\(row.id)",
                title: "Open task",
                subtitle: "\(row.title) · \(proj) · \(statusLabel) · \(row.id)",
                group: .tasks,
                action: .selectTask(taskId: row.id),
                priority: row.status == .needs ? 88 : (row.status == .running ? 78 : 40)
            ))
        }

        for card in roadmapCards {
            let proj = card.projectName ?? "All projects"
            items.append(PaletteItem(
                id: "roadmap-\(card.id)",
                title: "Open roadmap item",
                subtitle: "\(card.title) · \(proj) · \(card.id)",
                group: .roadmap,
                action: .selectRoadmapItem(itemId: card.id),
                priority: card.needsYou ? 89 : 52
            ))
        }

        return items
    }

    public static func filter(
        items: [PaletteItem], query rawQuery: String, preferredGroups: [PaletteGroup] = []
    ) -> [PaletteItem] {
        let query = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let order = PaletteGroup.allCases.sorted {
            (preferredGroups.firstIndex(of: $0) ?? Int.max) < (preferredGroups.firstIndex(of: $1) ?? Int.max)
        }
        var groups: [PaletteGroup: [(item: PaletteItem, score: Int)]] = [:]
        for item in items {
            guard let score = matchScore(item, query: query) else { continue }
            groups[item.group, default: []].append((item, score))
        }

        let best = groups.mapValues { $0.map(\.score).max() ?? 0 }
        return order.filter { groups[$0] != nil }
            .sorted { best[$0, default: 0] > best[$1, default: 0] }
            .flatMap { group in
                groups[group, default: []].sorted {
                    let left = $0.score + $0.item.priority
                    let right = $1.score + $1.item.priority
                    if left != right { return left > right }
                    return $0.item.title.localizedCaseInsensitiveCompare($1.item.title) == .orderedAscending
                }.map(\.item)
            }
    }

    private static func matchScore(_ item: PaletteItem, query: String) -> Int? {
        if query.isEmpty { return 0 }
        let title = item.title.lowercased()
        let detail = item.subtitle.lowercased()
        if title == query { return 600 }
        if title.hasPrefix(query) { return 500 }
        if title.contains(query) { return 400 }

        switch item.action {
        case .selectTask, .selectRoadmapItem, .switchProfile:
            if detail.contains(query) { return 400 }
        case .handOff(_, let person):
            let name = person.lowercased()
            if name == query || "hand off \(name)".hasPrefix(query) { return 400 }
        case .promoteCandidate:
            if "promote".hasPrefix(query) { return 400 }
        case .openCandidatePr:
            if query == "open pr" { return 400 }
        default: break
        }
        if detail.contains(query) || item.id.lowercased().contains(query) { return 300 }
        let combined = "\(item.group.rawValue.lowercased()) \(title) \(detail)"
        return fuzzyScore(query: query, target: combined).map { min($0, 200) }
    }

    public static func fuzzyScore(query: String, target: String) -> Int? {
        if target.contains(query) {
            if target.hasPrefix(query) { return 200 }
            return 140
        }
        var qIdx = query.startIndex
        var tIdx = target.startIndex
        var score = 0
        var consecutive = 0

        while qIdx < query.endIndex && tIdx < target.endIndex {
            if query[qIdx] == target[tIdx] {
                consecutive += 1
                score += 10 + (consecutive * 6)
                if tIdx == target.startIndex {
                    score += 15
                } else {
                    let prev = target[target.index(before: tIdx)]
                    if prev == " " || prev == "-" || prev == "_" || prev == "/" {
                        score += 12
                    }
                }
                qIdx = query.index(after: qIdx)
            } else {
                consecutive = 0
            }
            tIdx = target.index(after: tIdx)
        }
        return qIdx == query.endIndex ? score : nil
    }
}
