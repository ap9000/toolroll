import Foundation
import ToolrollCore
import struct ToolrollShared.ForYou
import struct ToolrollShared.ForYouGroup
import enum ToolrollShared.EngineLink

extension WorkbenchStore {
    var forYou: ForYou? {
        sidebarSearch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? workRowsResponse.forYou : nil
    }

    var otherWaitingRows: [WorkRow] { ungrouped(waitingRows, forYou) }

    private func ungrouped(_ rows: [WorkRow], _ forYou: ForYou?) -> [WorkRow] {
        let grouped = Set(forYou?.grouped ?? [])
        return needsOrder.sorted(rows.filter { !grouped.contains($0.id) }) { $0.need?.at }
    }

    var otherAsks: [NeedRow] { workRowsResponse.needs.flatMap(\.rows).filter { $0.turboThreadId == nil } }

    var waitingEverywhere: [WorkRow] {
        let waiting = workRowsResponse.rows.filter(\.isWaiting)
        guard let forYou = workRowsResponse.forYou else { return ungrouped(waiting, nil) }
        return forYou.groups.map(headRow) + ungrouped(waiting, forYou)
    }

    func group(for id: String) -> ForYouGroup? { forYou?.groups.first { $0.id == id } }

    func headRow(_ group: ForYouGroup) -> WorkRow {
        workRowsResponse.rows.first { $0.id == group.id }
            ?? WorkRow(id: group.id, title: group.title, href: group.href, project: group.project,
                       status: group.before != nil ? .queued : group.kind == .failed ? .failed : .needs, word: group.action.label, seen: group.seen)
    }

    func heldUpRow(_ id: String) -> WorkRow? {
        if let steps = stepCards, steps.task.id == id || steps.task.root == id {
            let needs = steps.cards.contains { $0.needsYou } || steps.question != nil
            return WorkRow(id: id, title: steps.task.title, project: steps.task.project,
                           status: needs ? .needs : TaskStatusTone(fromWire: steps.task.state ?? "queued"), word: steps.headline ?? "", waitsFor: steps.waitsFor)
        }
        if let group = workRowsResponse.forYou?.groups.first(where: { $0.id == id }) { return headRow(group) }
        return workRowsResponse.forYou?.groups.lazy.compactMap(\.waiting).flatMap(\.rows).first { $0.id == id }
            .map { WorkRow(id: id, title: $0.title, href: $0.href, status: .queued, word: $0.line) }
    }

    var isOpeningTask: Bool { openingTaskId != nil && openingTaskId == selectedTaskId && stepCards == nil }

    func open(_ link: EngineLink) {
        switch link {
        case .task(let id): Task { await selectTask(id) }
        case .queued: isQueueOpen = true
        }
    }
}

extension WorkRow {
    var isWaiting: Bool {
        archived == nil && movedToRoadmap == nil && status != .finished
            && (need != nil || status == .needs || (status == .failed && rank == 0))
    }

    var isUnread: Bool {
        seen == false && (isWaiting || (status == .finished && rank == 3 && archived == nil && movedToRoadmap == nil))
    }
}

extension WorkbenchStore {
    func openNotification(_ selection: DesktopNotifier.Selection) async {
        isNotificationBellOpen = false
        switch selection {
        case .home, .requests: openWorkHome()
        case .task(let id):
            guard workRowsResponse.rows.contains(where: { $0.id == id }) else { openWorkHome(); return }
            workspaceMode = .workbench
            await selectTask(id)
        case .chat(let id):
            guard chatThreads.contains(where: { $0.id == id }) else { openWorkHome(); return }
            workspaceMode = .workbench
            selectChatThread(id)
        case .alert(let id):
            let owner = sender
            let target = try? await client?.alertTarget(id)
            guard still(owner)?.client === owner.client else { return }
            guard let target else { openWorkHome(); return }
            let project = projectsRead?.projects.first { $0.path == target.project && resolvedProjectPath(for: $0.name) == target.project }?.name
            switch target.place {
            case .workflow:
                openWorkHome()
                if let path = target.cardPath { await openFlowDecision(href: path) }
                else { isWorkflowListOpen = true }
            case .lead:
                selectedProject = project
                openLeadCanvas()
            case .projects, .project, .sync, .integrations:
                if let project { openProjectSettings(projectName: project) }
                else if target.place == .project && target.project == nil { openLiveFleet() }
                else { openWorkHome() }
            case .providers, .models, .checkAgent: showSettings(.agents)
            case .sessions, .backups, .storage: showSettings(.connection)
            case .updates: showSettings(.about)
            case .system: openLiveFleet()
            case .board, .spend: openWorkHome()
            }
        }
    }

    func openAsk(_ ask: NeedRow) {
        isNotificationBellOpen = false
        let href = ask.action?.href ?? ask.href
        if let ref = flowCardRef(href: href), ask.id == "flow:\(ref.card)" {
            Task { [sender] in
                guard still(sender) != nil else { return }
                await openFlowDecision(href: href)
            }
        } else if let href, href.hasPrefix("/t/"), let id = href.split(separator: "/").dropFirst().first,
                  (href == "/t/\(id)" || href == "/t/\(id)/release"),
                  id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) {
            Task { [sender] in
                guard still(sender) != nil else { return }
                await selectTask(String(id))
            }
        } else if ask.id.hasPrefix("project-access:"), let name = ask.project,
                  resolvedProjectPath(for: name) == String(ask.id.dropFirst("project-access:".count)) {
            openProjectSettings(projectName: name)
        } else if ask.id == "setup:project" {
            isAddProjectSheetOpen = true
        } else if ask.id == "setup:agent" {
            showSettings(.agents)
        } else if ask.id == "setup:builder" || (ask.id.hasPrefix("harness-problem:") && href == "/system") {
            openLiveFleet()
        } else {
            openWorkHome()
        }
    }
}
