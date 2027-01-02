import Foundation
import Observation
import ToolrollCompanionCore

@MainActor
@Observable
final class UpdateCoordinator {
    private(set) var updateTick = 0
    @ObservationIgnored var pendingUpdateStatus: UpdateStatus?
    @ObservationIgnored private var readGeneration = 0

    private(set) var lastUpdateStatus: UpdateStatus?
    private(set) var lastUpdateSeenAt: Date?
    private var unreachableSince: Date?
    private(set) var updateLoading = false
    var updateError: String?
    private var restartWindowGeneration = 0
    @ObservationIgnored private var restartWindowTask: Task<Void, Never>?
    var updateSheetMac: String?

    func invalidate() { updateTick &+= 1 }

    func restore(_ status: UpdateStatus?, seenAt: Date?) {
        lastUpdateStatus = status
        lastUpdateSeenAt = seenAt
        syncRestartContinuity()
    }

    func flushPush(app: CompanionAppState) async {
        let inline = pendingUpdateStatus
        pendingUpdateStatus = nil
        if let inline {
            applyUpdateStatus(inline, app: app)
        } else {
            await refreshUpdateStatus(quiet: true, forMac: nil, app: app)
        }
    }

    private func activeKnownRestart(now: Date = Date()) -> RestartContinuity.KnownRestart? {
        _ = restartWindowGeneration
        guard let status = lastUpdateStatus else { return nil }
        if status.state != .restarting {
            guard unreachableSince != nil else { return nil }
        }
        return RestartContinuity.knownRestart(
            status: status,
            seenAt: lastUpdateSeenAt,
            unreachableSince: unreachableSince,
            now: now
        )
    }

    var isRestartingUpdate: Bool {
        activeKnownRestart() != nil
    }

    func restartingBannerLine(workspaceLabel: String) -> String? {
        guard let restart = activeKnownRestart(), let status = lastUpdateStatus else { return nil }
        return RestartContinuity.bannerLine(status: status, macName: workspaceLabel, showsCount: restart.showsCount)
    }

    var restartingSecondaryLine: String? {
        guard activeKnownRestart() != nil, let status = lastUpdateStatus else { return nil }
        return RestartContinuity.secondaryLine(status: status)
    }

    func clearUpdateState() {
        pendingUpdateStatus = nil
        readGeneration &+= 1
        restartWindowTask?.cancel()
        restartWindowTask = nil
        lastUpdateStatus = nil
        lastUpdateSeenAt = nil
        unreachableSince = nil
        updateLoading = false
        updateError = nil
        updateSheetMac = nil
    }

    func liveStateChanged(_ up: Bool) {
        if up {
            guard unreachableSince != nil else { return }
            unreachableSince = nil
        } else {
            guard unreachableSince == nil else { return }
            unreachableSince = Date()
        }
        syncRestartContinuity()
    }

    private func syncRestartContinuity(now: Date = Date()) {
        restartWindowTask?.cancel()
        restartWindowTask = nil
        guard let restart = activeKnownRestart(now: now) else { return }
        let remaining = restart.endsAt.timeIntervalSince(now)
        guard remaining > 0 else { return }
        restartWindowTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(remaining))
            guard !Task.isCancelled, let self else { return }
            self.restartWindowGeneration += 1
            self.syncRestartContinuity()
        }
    }

    private func applyUpdateStatus(_ status: UpdateStatus, app: CompanionAppState) {
        readGeneration &+= 1
        updateLoading = false
        lastUpdateStatus = status
        lastUpdateSeenAt = Date()
        unreachableSince = nil
        updateError = nil
        syncRestartContinuity()
        app.scheduleSnapshot()
    }

    func refreshUpdateStatus(quiet: Bool, forMac expectedMac: String?, app: CompanionAppState) async {
        if let expectedMac, app.activeMacID != expectedMac { return }
        guard app.supportsUpdates else { return }
        guard let ticket = app.sessionTicket(), let session = app.currentSession(ticket) else { return }
        if let expectedMac, session.id != expectedMac { return }
        readGeneration &+= 1
        let read = readGeneration
        func current() -> Bool {
            read == readGeneration && !Task.isCancelled && app.isCurrent(ticket, session)
                && (expectedMac == nil || app.activeMacID == expectedMac)
        }
        if !quiet {
            updateLoading = true
            updateError = nil
        }
        defer { if read == readGeneration { updateLoading = false } }
        do {
            let status = try await session.source.updateStatus()
            guard current() else { return }
            applyUpdateStatus(status, app: app)
        } catch let rpc as CompanionRPCError where rpc.code == "not_operator" || rpc.code == CompanionRPCError.unsupported {
            guard current() else { return }
            if !quiet { updateError = rpc.message }
        } catch {
            guard current() else { return }
            if !quiet && !isRestartingUpdate {
                updateError = loadFailureMessage(error)
            }
        }
    }

    func performUpdateAction(_ action: UpdateSheetModel.Action, forMac expectedMac: String?, app: CompanionAppState) async -> Bool {
        if let expectedMac, app.activeMacID != expectedMac {
            if updateSheetMac == expectedMac { updateSheetMac = nil }
            return false
        }
        guard !app.actionInFlight, app.canRunActions, app.supportsUpdates else { return false }
        guard let current = lastUpdateStatus else {
            await refreshUpdateStatus(quiet: false, forMac: expectedMac, app: app)
            return false
        }
        let model = UpdateSheetModel(status: current, macName: app.workspaceLabel)
        let boundAttemptId = model.boundAttemptId(for: action)
        let ticket = app.sessionTicket()
        guard let session = app.currentSession(ticket), expectedMac == nil || session.id == expectedMac else {
            if let expectedMac, updateSheetMac == expectedMac { updateSheetMac = nil }
            return false
        }
        updateError = nil
        return await app.withExclusiveWrite {
            await submit(action, current: current, boundAttemptId: boundAttemptId, expectedMac: expectedMac,
                         ticket: ticket, session: session, app: app)
        } ?? false
    }

    private func submit(_ action: UpdateSheetModel.Action, current: UpdateStatus, boundAttemptId: String?,
                        expectedMac: String?, ticket: MacSessions.Ticket?, session: MacSession, app: CompanionAppState) async -> Bool {
        func stillCurrent() -> Bool {
            app.isCurrent(ticket, session) && (expectedMac == nil || app.activeMacID == expectedMac)
        }

        let (kind, when, version, escalate): (UpdateActionKind, UpdateWhen?, String?, Bool) = switch action {
        case .updateNow(let escalate): (.start, .now, current.to, escalate)
        case .updateWhenIdle: (.start, .whenIdle, current.to, false)
        case .cancel: (.cancel, nil, current.to, false)
        case .rollback(let target): (.rollback, nil, target, false)
        }
        do {
            let challenge = try await session.source.updateChallenge(
                action: kind, attemptId: boundAttemptId, from: current.from, to: version,
                when: when, at: nil, escalate: escalate ? true : nil
            )
            guard stillCurrent(), !Task.isCancelled else { return false }
            let assertion = try await app.updateProof(challenge)
            guard stillCurrent(), app.canRunActions, !Task.isCancelled else { return false }

            let attempt = challenge.binding?.attemptId ?? boundAttemptId
            let target = challenge.binding?.to ?? version
            let response: UpdateActedResponse
            switch kind {
            case .start:
                response = try await session.source.startUpdate(
                    when: when ?? .now, at: nil, version: target, escalate: escalate,
                    attemptId: attempt, challenge: challenge.challenge, assertion: assertion
                )
            case .cancel:
                response = try await session.source.cancelUpdate(
                    to: target, attemptId: attempt, challenge: challenge.challenge, assertion: assertion
                )
            case .rollback:
                response = try await session.source.rollbackUpdate(
                    to: target, attemptId: attempt, challenge: challenge.challenge, assertion: assertion
                )
            }
            guard stillCurrent() else { return false }
            applyUpdateStatus(response.status, app: app)
            if !response.ok {
                updateError = response.message
            }
            return response.ok
        } catch let rpc as CompanionRPCError where rpc.code == "stale" || rpc.code == ApprovalCopy.changed {
            guard stillCurrent() else { return false }
            await refreshUpdateStatus(quiet: true, forMac: expectedMac, app: app)
            guard stillCurrent() else { return false }
            updateError = rpc.message.isEmpty ? "Update status changed. Refreshed." : rpc.message
            return false
        } catch is CancellationError {
            return false
        } catch is CompanionConnectionError {
            guard stillCurrent() else { return false }
            reportUnconfirmedUpdate()
            return false
        } catch {
            guard stillCurrent() else { return false }
            if let failure = ApprovalCopy.failure(error, verb: .approve) {
                updateError = failure.message
            } else {
                updateError = loadFailureMessage(error)
            }
            return false
        }
    }
}

extension CompanionAppState {
    var updateTick: Int { updates.updateTick }
    var lastUpdateStatus: UpdateStatus? { updates.lastUpdateStatus }
    var updateLoading: Bool { updates.updateLoading }
    var updateError: String? { updates.updateError }
    var isRestartingUpdate: Bool { updates.isRestartingUpdate }
    var restartingBannerLine: String? { updates.restartingBannerLine(workspaceLabel: workspaceLabel) }
    var restartingSecondaryLine: String? { updates.restartingSecondaryLine }
    var updateSheetMac: String? {
        get { updates.updateSheetMac }
        set { updates.updateSheetMac = newValue }
    }

    func refreshUpdateStatus(quiet: Bool = false, forMac expectedMac: String? = nil) async {
        await updates.refreshUpdateStatus(quiet: quiet, forMac: expectedMac, app: self)
    }

    @discardableResult
    func performUpdateAction(_ action: UpdateSheetModel.Action, forMac expectedMac: String? = nil) async -> Bool {
        await updates.performUpdateAction(action, forMac: expectedMac, app: self)
    }
}
