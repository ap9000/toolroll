import AppKit
import Foundation
import ToolrollCore

extension WorkbenchStore {
    static let cancellableStates: Set<String> = ["queued", "failed", "running"]
    private static let archiveRetryInterval: Duration = .seconds(1)
    private static let archiveRetryLimit = 30
    static let stillWorkingWords = "still has work going on"
    private static let archiveReason = "Archived from the Mac app"

    public var canArchiveTasks: Bool { activeProfile.isDemo || isLocalSession }

    func prepareCancel(taskId: String, alsoArchive: Bool, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        guard isFreeForTaskAction() else { return }
        if activeProfile.isDemo {
            notice = WorkbenchNotice(kind: .info, message: "Demo tasks can't be cancelled.")
            return
        }
        guard let client = sender.client else { return }
        do {
            let steps = try await client.fetchSteps(taskId: taskId)
            guard still(sender) != nil else { return }
            if steps.liveRun != nil {
                notice = WorkbenchNotice(kind: .info, message: "This task is running right now. Stop it first, or use Stop & Archive.")
                return
            }
            guard let state = steps.task.state, Self.cancellableStates.contains(state) else {
                notice = WorkbenchNotice(kind: .info, message: "This task has already ended, so there's nothing to cancel.")
                return
            }
            pendingCancel = PendingCancel(
                taskId: steps.task.id, title: steps.task.title, state: state,
                shownRun: steps.shownRunForCancel, alsoArchive: alsoArchive
            )
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func prepareStopAndArchive(_ row: WorkRow, from sender: Sender) {
        guard still(sender) != nil, canStartArchive() else { return }
        pendingCancel = PendingCancel(
            taskId: row.id,
            title: row.title,
            state: "running",
            shownRun: nil,
            alsoArchive: true,
            stopLiveRun: true
        )
    }

    func confirmCancel(_ pending: PendingCancel, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        pendingCancel = nil
        if pending.stopLiveRun {
            let row = workRowsResponse.rows.first(where: { $0.id == pending.taskId })
                ?? WorkRow(id: pending.taskId, title: pending.title, status: .running, word: "Running")
            await archiveTask(row, from: sender)
            return
        }
        guard let client = sender.client else { return }
        busyLabel = "Cancelling task…"
        defer { busyLabel = nil }
        do {
            let reply = try await client.cancelTask(taskId: pending.taskId, state: pending.state, runId: pending.shownRun)
            guard still(sender) != nil else { return }
            guard pending.alsoArchive else {
                notice = WorkbenchNotice(kind: .info, message: reply)
                await refreshAll()
                return
            }
            let failure = await archiveOne(id: pending.taskId, running: false, from: sender)
            guard still(sender) != nil else { return }
            let row = WorkRow(id: pending.taskId, title: pending.title, status: .finished, word: "Cancelled")
            await finishArchive(archived: failure == nil ? [row] : [], failure: failure, asked: 1)
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
            await refreshAll()
        }
    }

    static let taskModelPhases = ["plan", "build"]

    public func taskStepsForPicker(_ taskId: String) -> StepCardsResponse? {
        for steps in [modelPickerSteps, stepCards].compactMap({ $0 }) where (steps.task.id == taskId || steps.task.root == taskId) && steps.agentChoices != nil {
            return steps
        }
        return nil
    }

    public func loadPickerChoices(taskId: String) async {
        guard taskStepsForPicker(taskId)?.agentChoices == nil else { return }
        modelPickerSteps = try? await client?.fetchSteps(taskId: taskId, withChoices: true)
    }

    public func openTaskModelPicker(taskId: String) async {
        modelChangeError = nil
        modelPickerSteps = try? await client?.fetchSteps(taskId: taskId, withChoices: true)
        modelPickerTaskId = taskId
    }

    func setTaskModel(taskId: String, roleKey: String, value: String, label: String, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        guard let client = sender.client, !activeProfile.isDemo else {
            modelChangeError = "Demo tasks keep their models."
            return
        }
        modelChangeError = nil
        do {
            let steps = try await client.fetchSteps(taskId: taskId)
            guard still(sender) != nil else { return }
            guard let digest = steps.scopeDigest else {
                modelChangeError = "This task has no plan to change models on yet."
                return
            }
            if steps.liveRun != nil {
                let phase = roleKey == "all" ? "build" : roleKey
                modelPickerTaskId = nil
                pendingModelPick = ModelPick(taskId: steps.task.id, phase: phase, value: value, label: label, sawDigest: digest)
                return
            }
            busyLabel = "Changing models…"
            defer { busyLabel = nil }
            var sawDigest = digest
            var reply = ""
            for phase in roleKey == "all" ? Self.taskModelPhases : [roleKey] {
                reply = try await client.routeTask(taskId: steps.task.id, phase: phase, agent: value, sawDigest: sawDigest)
                guard still(sender) != nil else { return }
                sawDigest = (try? await client.fetchSteps(taskId: steps.task.id).scopeDigest ?? sawDigest) ?? sawDigest
                guard still(sender) != nil else { return }
            }
            modelPickerTaskId = nil
            notice = WorkbenchNotice(kind: .info, message: reply)
            await refreshAll()
        } catch {
            guard still(sender) != nil else { return }
            modelChangeError = error.localizedDescription
        }
    }

    func applyModelPick(_ pick: ModelPick, when: String, from sender: Sender) async {
        guard let sender = still(sender) else { return }
        pendingModelPick = nil
        guard let client = sender.client else { return }
        busyLabel = when == "restart" ? "Restarting on \(pick.label)…" : "Saving the change…"
        defer { busyLabel = nil }
        do {
            let reply = try await client.routeTask(taskId: pick.taskId, phase: pick.phase, agent: pick.value, sawDigest: pick.sawDigest, when: when)
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .info, message: reply)
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
        await refreshAll()
    }

    func archiveTask(_ row: WorkRow, from sender: Sender) async {
        guard still(sender) != nil, canStartArchive() else { return }
        busyLabel = row.status == .running ? "Stopping before archiving…" : "Archiving…"
        defer { busyLabel = nil }
        let failure = await archiveOne(id: row.id, running: row.status == .running, from: sender)
        guard still(sender) != nil else { return }
        await finishArchive(archived: failure == nil ? [row] : [], failure: failure, asked: 1)
    }

    func archiveTasks(_ rows: [WorkRow], from sender: Sender) async {
        guard still(sender) != nil, !rows.isEmpty, canStartArchive() else { return }
        busyLabel = "Archiving \(rows.count) tasks…"
        defer { busyLabel = nil }
        var archived: [WorkRow] = []
        var firstFailure: String?
        for row in rows {
            guard still(sender) != nil else { return }
            if let failure = await archiveOne(id: row.id, running: row.status == .running, from: sender) {
                firstFailure = firstFailure ?? failure
            } else {
                archived.append(row)
            }
        }
        guard still(sender) != nil else { return }
        bulkSelection = []
        await finishArchive(archived: archived, failure: firstFailure, asked: rows.count)
    }

    func restoreTask(taskId: String, from sender: Sender) async {
        await restoreTasks([taskId], from: sender)
    }

    func restoreTasks(_ taskIds: [String], from sender: Sender) async {
        guard let client = still(sender)?.client, !taskIds.isEmpty else { return }
        busyLabel = "Restoring…"
        defer { busyLabel = nil }
        var restored = 0
        var failure: String?
        for id in taskIds {
            do {
                _ = try await client.restoreTask(taskId: id)
                guard still(sender) != nil else { return }
                restored += 1
            } catch {
                guard still(sender) != nil else { return }
                failure = failure ?? error.localizedDescription
            }
        }
        let message = restored == 1 && taskIds.count == 1 ? "Restored." : "Restored \(restored) of \(taskIds.count)."
        notice = WorkbenchNotice(kind: failure == nil ? .info : .refusal, message: failure.map { "\(message) \($0)" } ?? message)
        await refreshAll()
        if taskIds.count == 1, restored == 1 { await selectTask(taskIds[0]) }
    }

    func performNoticeAction(_ action: NoticeAction, from sender: Sender) async {
        switch action {
        case .restore(let taskId): await restoreTask(taskId: taskId, from: sender)
        case .restoreAll(let taskIds): await restoreTasks(taskIds, from: sender)
        case .signIn:
            if isLocalSession {
                if await connectToLocalConsoleIfAvailable(silent: false, autoStart: true) {
                    return
                }
                if pendingLocalConsole != nil || passwordSet == true {
                    signInProblem = nil
                    isSignInSheetOpen = true
                } else {
                    showSettings(.computers)
                }
            } else {
                showWorkspacePairing()
            }
        }
    }

    var selectableRows: [WorkRow] { visibleRows }

    public var bulkSelectedRows: [WorkRow] { selectableRows.filter { bulkSelection.contains($0.id) } }

    public func handleRowClick(_ row: WorkRow) async {
        let flags = NSEvent.modifierFlags
        let ordered = selectableRows
        guard ordered.contains(where: { $0.id == row.id }) else {
            bulkSelection = []
            await selectTask(row.id)
            return
        }
        if flags.contains(.command) {
            if bulkSelection.isEmpty, let current = selectedTaskId, !isComposingNewWork { bulkSelection.insert(current) }
            if bulkSelection.contains(row.id) { bulkSelection.remove(row.id) } else { bulkSelection.insert(row.id) }
            bulkAnchorId = row.id
            return
        }
        if flags.contains(.shift), let anchor = bulkAnchorId ?? selectedTaskId,
           let from = ordered.firstIndex(where: { $0.id == anchor }), let to = ordered.firstIndex(where: { $0.id == row.id }) {
            bulkSelection = Set(ordered[min(from, to)...max(from, to)].map(\.id))
            return
        }
        bulkSelection = []
        bulkAnchorId = row.id
        await selectTask(row.id)
    }

    private func canStartArchive() -> Bool {
        guard isFreeForTaskAction() else { return false }
        if activeProfile.isDemo {
            notice = WorkbenchNotice(kind: .info, message: "Demo tasks can't be archived.")
            return false
        }
        return client != nil
    }

    func archiveOne(id: String, running: Bool, from sender: Sender) async -> String? {
        guard let client = still(sender)?.client else { return "Not connected to Toolroll." }
        if running, let steps = try? await client.fetchSteps(taskId: id), let live = steps.liveRun, still(sender) != nil {
            _ = try? await client.stopTask(taskId: steps.task.id, runId: live)
        }
        for attempt in 1...Self.archiveRetryLimit {
            guard let client = still(sender)?.client else { return Sender.accountChanged }
            do {
                _ = try await client.archiveTask(taskId: id, reason: Self.archiveReason)
                return nil
            } catch {
                let words = error.localizedDescription
                guard words.contains(Self.stillWorkingWords) else { return words }
                if attempt < Self.archiveRetryLimit { try? await Task.sleep(for: Self.archiveRetryInterval) }
            }
        }
        return "Stopped. It's still winding down, so archive it again in a moment."
    }

    func finishArchive(archived: [WorkRow], failure: String?, asked: Int) async {
        await leaveSelectionIfArchived(Set(archived.map(\.id)))
        let ids = archived.map(\.id)
        if ids.isEmpty {
            notice = WorkbenchNotice(kind: .refusal, message: failure ?? "Nothing was archived.")
        } else {
            let done = ids.count == 1 ? "Archived \u{201C}\(archived[0].title)\u{201D}." : "Archived \(ids.count) tasks."
            let rest = failure.map { " \(asked - ids.count) couldn't be: \($0)" } ?? ""
            notice = WorkbenchNotice(kind: .info, message: done + rest,
                                     action: ids.count == 1 ? .restore(taskId: ids[0]) : .restoreAll(taskIds: ids))
        }
        await refreshAll()
    }

    private func isFreeForTaskAction() -> Bool {
        guard busyLabel == nil else {
            notice = WorkbenchNotice(kind: .info, message: "Wait for \u{201C}\(busyLabel ?? "the last action")\u{201D} to finish.")
            return false
        }
        return true
    }

    private func leaveSelectionIfArchived(_ archived: Set<String>) async {
        guard let current = selectedTaskId, archived.contains(current), !isComposingNewWork else { return }
        let ordered = selectableRows
        let remaining = ordered.filter { !archived.contains($0.id) }
        guard let idx = ordered.firstIndex(where: { $0.id == current }), !remaining.isEmpty else {
            openWorkHome()
            return
        }
        let after = ordered[idx...].first { !archived.contains($0.id) } ?? remaining.last!
        await selectTask(after.id)
    }

    func automationAct(_ automation: Automation, trigger: AutomationTrigger, act: String, from sender: Sender) async {
        guard let client = still(sender)?.client, !activeProfile.isDemo else { return }
        guard busyLabel == nil else { return }
        busyLabel = act == "pause" ? "Pausing…" : act == "resume" ? "Resuming…" : "Starting…"
        defer { busyLabel = nil }
        do {
            let reply = try await client.automationTrigger(flowId: automation.id, triggerId: trigger.id, act: act)
            guard still(sender) != nil else { return }
            let ours = "\(automation.name): \(act == "pause" ? "paused" : act == "resume" ? "resumed" : "checked now")."
            notice = WorkbenchNotice(kind: .info, message: reply == "Done." || reply.isEmpty ? ours : reply)
        } catch {
            guard still(sender) != nil else { return }
            notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
        let read = try? await client.fetchAutomations()
        if self.client === client { automations = read }
    }

    func toggleAutomation(_ automation: Automation, from sender: Sender) async {
        let act = automation.isPaused ? "resume" : "pause"
        for trigger in automation.triggers where trigger.isPaused == (act == "resume") && still(sender) != nil {
            await automationAct(automation, trigger: trigger, act: act, from: sender)
        }
    }

    func runAutomationNow(_ automation: Automation, from sender: Sender) async {
        guard let trigger = automation.runNowTrigger else { return }
        await automationAct(automation, trigger: trigger, act: "check", from: sender)
    }
}
