import enum ToolrollShared.CompanionSecretRedactor
import ToolrollCore
import struct ToolrollShared.SessionInfo
import struct ToolrollShared.SessionInfoModel
import enum ToolrollShared.WorkTone

extension WorkbenchStore {
    var offersSessionInfo: Bool {
        workspaceMode == .workbench && !isSetupOpen && (activeProfile.isDemo || supportsSessionInfo != false)
    }

    var visibleInspectorTabs: [InspectorTab] {
        if workspaceMode == .workbench, selectedTaskId != nil, !isSetupOpen {
            let tabs: [InspectorTab] = [.terminal, .diff]
            if inspectorTab == .launcher { return tabs }
            return tabs.contains(inspectorTab) ? tabs : tabs + [inspectorTab]
        }
        return InspectorTab.allCases.filter {
            $0 != .launcher && ($0 != .session || offersSessionInfo || inspectorTab == .session)
        }
    }

    var activeSessionInfoTarget: SessionInfoTarget? {
        guard workspaceMode == .workbench, !isSetupOpen else { return nil }
        if paneWorkspace.isSplit, let pane = paneWorkspace.zoomedPane ?? paneWorkspace.focusedPane {
            switch pane.content {
            case .agentChat(let id): return chatTarget(id)
            case .terminal: return terminalTarget(paneTerminalSummary(for: pane))
            case .cliThread, .artifact: return nil
            case .activeWork: break
            }
        }
        if let chat = selectedChatThread { return chatTarget(chat.id) }
        if showingStandaloneTerminal {
            let id = secondaryTerminalFocused && isTerminalSplitOpen ? terminalStore.splitTerminalId : selectedTerminalId
            return terminalTarget(terminalSummary(forId: id))
        }
        guard !isComposingNewWork, selectedCliThreadId == nil, let task = selectedRow?.id else { return nil }
        if taskViewMode != .activity, let summary = terminalSummary(forId: taskTerminalId(task)),
           let target = terminalTarget(summary) { return target }
        return runTarget(task)
    }

    private func chatTarget(_ id: String) -> SessionInfoTarget? {
        ToolrollClient.isHex32ThreadId(id) ? .directChat(id) : nil
    }

    private func terminalTarget(_ summary: TerminalSummary?) -> SessionInfoTarget? {
        guard let summary else { return nil }
        if let id = summary.threadId { return chatTarget(id) }
        if let run = summary.run { return run > 0 ? .run(run) : nil }
        return summary.task.flatMap(runTarget)
    }

    private func runTarget(_ task: String) -> SessionInfoTarget? {
        let cards = stepCards?.task.id == task ? stepCards : nil
        let selected = task == selectedTaskId ? selectedLiveRunId : nil
        let current = selected ?? cards?.liveRun ?? cards?.review?.run ?? cards?.latestRun
        let overview = taskOverview?.taskId == task ? taskOverview?.runId : nil
        let fallback = overview ?? liveTile(forTaskId: task)?.runId
        let run = current ?? cards?.cards.flatMap(\.runs).max() ?? fallback
        guard let id = run, id > 0 else { return nil }
        return .run(id)
    }

    func sessionDetails(_ info: SessionInfo) -> SessionDetails {
        var details = SessionDetails(info)
        if let id = info.threadId, let chat = chats.indexedThread(id) {
            if let step = chat.pendingStep {
                details.status = ("Needs you", .needs)
                details.step = step.hidden ? "Waiting for approval" : step.title
            } else if !info.live {
                if chat.lastStatus == "failed" { details.status = ("Failed", .failed) }
                if chat.lastStatus == "stopped" { details.status = ("Stopped", .neutral) }
            } else if let last = chat.messages.last, last.isStreaming {
                details.step = last.tools.last { $0.status == "running" }?.name
            }
            if let rules = chat.guardrails {
                details.facts.append(.init(.access, "Permissions", rules.line))
                if rules.governed && rules.state == "on" && !rules.scopes.isEmpty {
                    details.facts.append(.init(.access, "Without asking", rules.scopes.map(\.label).joined(separator: ", ")))
                }
            }
            let account = activeProfile.account
            if !account.isEmpty && account != "local" { details.facts.append(.init(.agent, "Account", account)) }
        } else if let run = info.run {
            let tile = liveFleetTiles.first { $0.runId == run }
            let cards = (stepCards?.liveRun ?? stepCards?.latestRun ?? stepCards?.review?.run) == run ? stepCards : nil
            let overview = taskOverview?.runId == run ? taskOverview : nil
            if info.live {
                if cards?.question != nil || tile?.statusTone == .needs { details.status = ("Needs you", .needs) }
                else if isRunPaused(runId: run) { details.status = ("Paused", .neutral) }
                details.step = overview?.now?.text ?? overview?.nowDoing?.label ?? tile?.activityText
                    ?? cards?.cards.first(where: { $0.state == "current" })?.label
            } else if cards?.failure != nil || tile?.statusTone == .failed {
                details.status = ("Failed", .failed)
            } else if cards?.planStopped != nil {
                details.status = ("Stopped", .neutral)
            }
            if let task = tile?.taskId ?? cards?.task.id ?? overview?.taskId, let owner = presence.owners[task] ?? nil {
                details.facts.append(.init(.agent, "Task owner", owner))
            }
        }
        if let step = details.step {
            details.step = step.contains("\u{1B}") ? nil : CompanionSecretRedactor.displayLine(step, limit: 0)
        }
        return details
    }
}

struct SessionDetails {
    var status: (word: String, tone: WorkTone)
    var step: String?
    var facts: [SessionInfoModel.Fact]

    init(_ info: SessionInfo) {
        if info.live { status = ("Working", .live) }
        else if info.run != nil || info.finishedAt != nil { status = ("Finished", .neutral) }
        else { status = ("Idle", .neutral) }
        facts = SessionInfoModel(info, grouped: true).facts
    }
}
