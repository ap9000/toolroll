import Foundation
import ToolrollCore
import struct ToolrollShared.ForYou
import struct ToolrollShared.LeadTaskMention
import struct ToolrollShared.ForYouGroup
import enum ToolrollShared.EngineLink

extension WorkbenchStore {
    static func leadPage(_ item: LeadTaskMention) -> String? {
        switch item.destination {
        case .builders:
            var components = URLComponents()
            components.path = "/settings/computers"
            components.queryItems = [.init(name: "task", value: item.task), .init(name: "section", value: "start")]
            return components.string
        case .finding:
            let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
            return item.task.addingPercentEncoding(withAllowedCharacters: allowed).map { "/t/\($0)#findings" }
        case .page(let path): return path
        default: return nil
        }
    }

    func openLeadTask(_ item: LeadTaskMention, active: Bool) async {
        notifier.discardTap()
        if let path = Self.leadPage(item) { openInBrowser(path: path); return }
        if active {
            switch item.destination {
            case .signIn, .agents: showSettings(.agents); return
            case .questions: openDecideDeck(); return
            default: break
            }
        }
        let account = accountMark
        let origin = client
        await selectTask(item.task)
        guard client === origin, accountMark == account, selectedTaskRequest == item.task, let selected = selectedTaskId,
              selected == item.task || selected == stepCards?.task.id else { return }
        switch item.destination {
        case .diff(let run):
            isInspectorVisible = true
            inspectorTab = .diff
            if let run { await selectDiffRun(run) }
        case .record(let run):
            guard stepCards?.review?.run != run, let client,
                  let result = try? await client.fetchTaskResult(taskId: selected, runId: run),
                  accountMark == account, selectedTaskRequest == item.task, result.run == run,
                  selectedTaskId == selected, self.client === client else { return }
            leadRecord = result
        default: break
        }
    }

    var forYou: ForYou? {
        searchTerm.isEmpty ? workRowsResponse.forYou : nil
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
        return headRows(forYou) + ungrouped(waiting, forYou)
    }

    func group(for id: String) -> ForYouGroup? { forYou?.groups.first { $0.id == id } }

    func headRows(_ forYou: ForYou) -> [WorkRow] {
        let rows = Dictionary(workRowsResponse.rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return forYou.groups.map { rows[$0.id] ?? fallbackRow($0) }
    }

    func headRow(_ group: ForYouGroup) -> WorkRow {
        workRowsResponse.rows.first { $0.id == group.id } ?? fallbackRow(group)
    }

    private func fallbackRow(_ group: ForYouGroup) -> WorkRow {
        WorkRow(id: group.id, title: group.title, href: group.href, project: group.project,
                       status: group.before != nil ? .queued : group.kind == .failed ? .failed : .needs, word: group.action.label, seen: group.seen, provider: group.provider)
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
        notifier.discardTap()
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
    @discardableResult
    func openNotification(_ selection: DesktopNotifier.Selection) async -> Bool {
        guard let client, let tap = notifier.currentTap else { return false }
        let owner = sender
        func current() -> Bool {
            !Task.isCancelled && still(owner)?.client === client && notifier.active && notifier.currentTap == tap
        }
        let previous = taskChat
        isNotificationBellOpen = false
        do {
            switch selection {
            case .home, .requests: openWorkHome()
            case .task(let id, let decision):
                guard ToolrollClient.validFiledTaskId(id) else { openWorkHome(); return true }
                let steps = try await client.fetchSteps(taskId: id)
                guard current() else { return false }
                guard taskChat === previous else { return true }
                guard steps.task.id == id || steps.task.root == id else { openWorkHome(); return true }
                await selectTask(id, steps: steps, fresh: true)
                guard current(), selectedTaskId == id, stepCards?.task.id == steps.task.id else { return false }
                let opened = taskChat
                if let decision, decision.hasPrefix("question:"), decision != steps.notificationDecision {
                    for _ in 0..<4 {
                        guard opened.settlement(decision) == nil, opened.chat.older != nil else { break }
                        await readOlderChat()
                        guard current(), selectedTaskId == id, taskChat === opened else { return false }
                        if opened.problem != nil { break }
                    }
                }
                arriveAtTask(decision)
            case .chat(let id):
                guard isLocalSession, ToolrollClient.isHex32ThreadId(id) else { openWorkHome(); return true }
                return try await readDirectChatDetail(threadId: id, openIfCurrent: current)
            case .alert(let id):
                let target = try await client.alertTarget(id)
                guard current() else { return false }
                guard let target else { openWorkHome(); return true }
                let project = projectsRead?.projects.first { $0.path == target.project && resolvedProjectPath(for: $0.name) == target.project }?.name
                switch target.place {
                case .workflow:
                    if let ref = flowCardRef(href: target.cardPath) {
                        let decision = try await readFlowDecision(ref, client: client)
                        guard current() else { return false }
                        openWorkHome()
                        flowDecision = decision
                    } else {
                        openWorkHome()
                        isWorkflowListOpen = true
                    }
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
        } catch {
            guard current() else { return false }
            if case .task = selection {
                guard taskChat === previous else { return true }
                if case ToolrollClientError.unauthenticated = error {
                    removeTaskChat(signedOut: true)
                    return true
                }
            }
            switch error {
            case ToolrollClientError.unreachable, ToolrollClientError.unauthenticated, is CancellationError: return false
            case ToolrollClientError.httpStatus(let status, _) where status >= 500: return false
            default: openWorkHome()
            }
        }
        return true
    }

    func openAsk(_ ask: NeedRow) {
        notifier.discardTap()
        isNotificationBellOpen = false
        (destination(of: ask) ?? openWorkHome)()
    }

    func opensHere(_ ask: NeedRow) -> Bool { destination(of: ask) != nil }

    private func destination(of ask: NeedRow) -> (() -> Void)? {
        let href = ask.action?.href ?? ask.href ?? ""
        if let ref = flowCardRef(href: href), ask.id == "flow:\(ref.card)" {
            return { [self] in
                Task { [sender] in
                    guard still(sender) != nil else { return }
                    await openFlowDecision(href: href)
                }
            }
        }
        if href.hasPrefix("/t/"), let id = href.split(separator: "/").dropFirst().first,
           href == "/t/\(id)" || href == "/t/\(id)/release",
           id.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) {
            return { [self] in
                Task { [sender] in
                    guard still(sender) != nil else { return }
                    await selectTask(String(id))
                }
            }
        }
        if ask.id.hasPrefix("project-access:"), let name = ask.project,
           resolvedProjectPath(for: name) == String(ask.id.dropFirst("project-access:".count)) {
            return { [self] in openProjectSettings(projectName: name) }
        }
        switch ask.id {
        case "setup:project": return { [self] in isAddProjectSheetOpen = true }
        case "setup:agent": return { [self] in showSettings(.agents) }
        case "setup:builder": return { [self] in openLiveFleet() }
        default: return ask.id.hasPrefix("harness-problem:") && href == "/system" ? { [self] in openLiveFleet() } : nil
        }
    }
}
