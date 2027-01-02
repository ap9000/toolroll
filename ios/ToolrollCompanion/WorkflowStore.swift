import Foundation
import Observation
import ToolrollCompanionCore
import os
import struct ToolrollShared.DemoProposal
import struct ToolrollShared.WorkflowList
import struct ToolrollShared.WorkflowPresetsResponse
import struct ToolrollShared.WorkflowEdit
import struct ToolrollShared.WorkflowInput
import struct ToolrollShared.WorkflowReview
import struct ToolrollShared.WorkflowResult
import struct ToolrollShared.WorkflowSaid
import struct ToolrollShared.WorkflowTap
import struct ToolrollShared.WorkflowTapped
import struct ToolrollShared.WorkflowAskRead
import struct ToolrollShared.WorkflowAsk
import enum ToolrollSharedUI.WorkflowProblem

@MainActor
@Observable
final class WorkflowStore {
    private(set) var workflowTick = 0

    func resetSession() {
        workflowTick &+= 1
        flowDecision = nil
        activeSkillRun = nil
        demoProposal = DemoProposal()
    }

    var flowDecision: FlowCardRead?

    struct LiveSkillRun: Identifiable, Equatable {
        let read: FlowCardRead
        let session: SkillStepSession
        let scope: String?
        var id: String { session.id }
    }
    var activeSkillRun: LiveSkillRun?

    func openFlowDecision(_ need: NeedRow, app: CompanionAppState) async -> String? {
        await openFlowDecision(href: need.action?.href ?? need.href, app: app)
    }

    func openFlowDecision(href: String, app: CompanionAppState) async -> String? {
        guard let ref = flowCardRef(href) else {
            SystemRouter.shared.cancelAlert()
            return "This workflow card is unavailable."
        }
        return await openFlowDecision(flow: ref.flow, card: ref.card, app: app)
    }

    func openFlowDecision(flow: Int, card: Int, app: CompanionAppState) async -> String? {
        SystemRouter.shared.cancelAlert()
        workflowTick &+= 1
        let started = workflowTick
        return await FlowDecisionRunner.open(flow: flow, card: card, currentScope: { started == workflowTick ? app.chatScope : nil },
            readCard: { scope in try await app.chatFetch(scope: scope) { try await $0.flowCard(flow: flow, card: card) } },
            readSkill: { scope in try await flowSkill(flow: flow, card: card, scope: scope, app: app) },
            present: showFlowDecision)
    }

    func presentFlowDecision(href: String, current: () -> Bool, app: CompanionAppState) async throws {
        guard let ref = flowCardRef(href) else {
            throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "This workflow card is unavailable.")
        }
        workflowTick &+= 1
        let started = workflowTick
        try await FlowDecisionRunner.presentCard(flow: ref.flow, card: ref.card,
            currentScope: { current() && started == workflowTick ? app.chatScope : nil },
            readCard: { scope in try await app.chatFetch(scope: scope) { try await $0.flowCard(flow: ref.flow, card: ref.card) } },
            readSkill: { scope in try await flowSkill(flow: ref.flow, card: ref.card, scope: scope, app: app) },
            present: showFlowDecision)
    }

    private func flowSkill(flow: Int, card: Int, scope: String, app: CompanionAppState) async throws -> SkillStepSession? {
        guard app.supportsSkillWorkflows else { return nil }
        return try await app.chatFetch(scope: scope) { try await $0.workflowSkillRead(flow: flow, card: card) }.session
    }

    private func showFlowDecision(_ read: FlowCardRead, session: SkillStepSession?, scope: String) {
        if let session {
            activeSkillRun = LiveSkillRun(read: read, session: session, scope: scope)
        } else {
            flowDecision = read
        }
    }

    func workflowPresets(project: String, scope: String?, app: CompanionAppState) async throws -> WorkflowPresetsResponse {
        guard app.supportsSkillWorkflows else { return WorkflowPresetsResponse(presets: []) }
        return try await app.chatFetch(scope: scope) { try await $0.workflowPresets(project: project) }
    }

    func workflowSkillRead(_ run: LiveSkillRun, app: CompanionAppState) async throws -> SkillStepSession? {
        try await app.chatFetch(scope: run.scope) { try await $0.workflowSkillRead(flow: run.read.flow.id, card: run.read.card.id) }.session
    }

    func workflowSkillAct(_ run: LiveSkillRun, action: SkillStepAction, app: CompanionAppState) async throws -> SkillStepActionResponse {
        do {
            let response = try await app.chatFetch(scope: run.scope) { try await $0.workflowSkillAct(flow: run.read.flow.id, card: run.read.card.id, action: action) }
            if response.movedTo != nil {
                Task {
                    guard run.scope == app.chatScope else { return }
                    await app.loadInbox(.needsYou, quiet: true)
                }
            }
            return response
        } catch let error as CompanionRPCError {
            throw workflowIssue(error)
        }
    }

    enum FlowDecisionResult: Equatable {
        case done(String)
        case changed
        case failed(String)
    }

    func workflowList(_ project: String?, _ offset: Int, app: CompanionAppState) async throws -> WorkflowList {
        if app.usesDemoData { return .example }
        return try await app.chatFetch { try await $0.workflowList(project: project, offset: offset) }
    }

    func workflowOpen(_ project: String, _ id: String, app: CompanionAppState) async throws -> WorkflowEdit {
        guard app.editsWorkflows else { throw WorkflowProblem.unavailable }
        do { return try await app.chatFetch { try await $0.workflowOpen(project: project, id: id) } }
        catch let error as CompanionRPCError { throw workflowIssue(error) }
    }

    func workflowChange(_ tap: WorkflowTap, _ edit: WorkflowEdit, app: CompanionAppState) async throws -> WorkflowTapped {
        if app.usesDemoData { return .example(tap, edit) }
        guard app.canRunActions else { throw workflowSaveFailure(OfflineError(), sent: false) }
        let key = UUID().uuidString.lowercased(), sent = OSAllocatedUnfairLock(initialState: false)
        do {
            return try await app.chatFetch {
                sent.withLock { $0 = true }
                return try await $0.workflowChange(tap, key: key)
            }
        } catch { throw workflowSaveFailure(error, sent: sent.withLock { $0 }) }
    }

    func workflowSay(_ ask: WorkflowAsk, app: CompanionAppState) async throws -> WorkflowSaid {
        do { return try await app.chatFetch { try await $0.workflowSay(ask) } }
        catch let error as CompanionRPCError { throw workflowIssue(error) }
    }

    func workflowSay(_ read: WorkflowAskRead, app: CompanionAppState) async throws -> WorkflowSaid {
        do { return try await app.chatFetch { try await $0.workflowSay(read) } }
        catch let error as CompanionRPCError { throw workflowIssue(error) }
    }

    func workflowAdjust(_ ask: WorkflowAdjustAsk, app: CompanionAppState) async throws -> WorkflowAdjusted {
        do { return try await app.chatFetch { try await $0.workflowAdjust(ask) } }
        catch let error as CompanionRPCError { throw workflowIssue(error) }
    }

    func workflowAdjust(_ read: WorkflowAdjustRead, app: CompanionAppState) async throws -> WorkflowAdjusted {
        do { return try await app.chatFetch { try await $0.workflowAdjust(read) } }
        catch let error as CompanionRPCError { throw workflowIssue(error) }
    }

    @ObservationIgnored private var demoProposal = DemoProposal()

    func workflowPreview(_ input: WorkflowInput, app: CompanionAppState) async throws -> WorkflowReview {
        if app.usesDemoData { return input.proposal == DemoProposal.id ? demoProposal.preview(input) : .example(input) }
        do { return try await app.chatFetch { try await $0.workflowPreview(input) } }
        catch let error as CompanionRPCError where input.edit != nil || input.change != nil || error.code == "refused" { throw workflowIssue(error) }
    }

    func workflowConfirm(_ input: WorkflowInput, _ review: WorkflowReview, app: CompanionAppState) async throws -> WorkflowResult {
        if app.usesDemoData { return input.proposal == DemoProposal.id ? demoProposal.confirm(input) : .example(input) }
        let changes = input.edit != nil || input.change != nil
        let ticket = app.sessionTicket()
        guard app.canRunActions, let session = app.currentSession(ticket) else { throw changes ? workflowSaveFailure(OfflineError(), sent: false) : OfflineError() }
        var sent = false
        let result = try await app.withExclusiveWrite {
            do {
                let challenge = try await session.source.workflowChallenge(input, review: review)
                guard app.isCurrent(ticket, session), challenge.verb == "flow", challenge.binding?.action == "workflow",
                      challenge.binding?.sawDigest == review.digest, challenge.freshApproved != true,
                      challenge.userVerification == "required", !challenge.challenge.isEmpty else { throw WorkflowProblem.unavailable }
                let result = try await PhoneWriteGate.submit(challenge, confirm: {
                    try await app.changeProof($0, session: session, demo: false)
                }) { assertion in
                    guard app.isCurrent(ticket, session), app.canRunActions, !Task.isCancelled else { throw OfflineError() }
                    sent = true
                    return try await session.source.workflowConfirm(input, review: review, challenge: challenge.challenge, assertion: assertion)
                }
                guard app.isCurrent(ticket, session) else { throw OfflineError() }
                return result
            } catch where changes { throw workflowSaveFailure(error, sent: sent) }
            catch let error as CompanionRPCError where error.code == "refused" { throw workflowIssue(error) }
        }
        guard let result else { throw changes ? workflowSaveFailure(OfflineError(), sent: false) : OfflineError() }
        return result
    }

    func decideFlow(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?, app: CompanionAppState) async -> FlowDecisionResult {
        guard app.canRunActions else { return .failed("You’re offline. Nothing was sent.") }
        guard let owner = app.actOwner() else { return .failed("Your Mac isn't connected right now.") }
        let session = owner.session, ticket = owner.ticket
        let scope = app.chatScope
        let stillCurrent = { app.chatScope == scope && app.owns(ticket, session) }
        do { try app.beginPhoneWrite() } catch { return .failed("Another action is still finishing.") }
        let asked = app.alwaysAsk
        defer { app.finishPhoneWrite(session, ticket: ticket, asked: asked) }
        do {
            let outcome = try await FlowDecisionRunner.run(read, choice: choice, note: note, source: owner.source,
                submissions: session?.submissions, allowSession: { !app.alwaysAsk && session?.lockOwed == false },
                current: { stillCurrent() && app.isActive }) { challenge in
                guard stillCurrent(), app.isActive, !Task.isCancelled else { throw CancellationError() }
                return try await app.changeProof(challenge, session: session, demo: session == nil)
            }
            guard stillCurrent() else { return .failed("Your Mac changed. Nothing was decided here.") }
            switch outcome {
            case .done(let said):
                await app.loadInbox(.needsYou, quiet: true)
                return .done(said)
            case .changed(let fresh):
                if flowDecision == read { flowDecision = fresh }
                return .changed
            }
        } catch {
            guard stillCurrent() else { return .failed("Your Mac changed. Nothing was decided here.") }
            await app.loadInbox(.needsYou, quiet: true)
            guard stillCurrent() else { return .failed("Your Mac changed. Nothing was decided here.") }
            if let failure = ApprovalCopy.responseFailure(error) {
                if failure.kind == .outcomeUnknown { app.outcomeUnknownMessage = failure.message }
                return .failed(failure.message)
            }
            return .failed("Nothing was decided.")
        }
    }
}

extension CompanionAppState {
    typealias LiveSkillRun = WorkflowStore.LiveSkillRun
    typealias FlowDecisionResult = WorkflowStore.FlowDecisionResult

    var workflowTick: Int { workflows.workflowTick }
    var flowDecision: FlowCardRead? {
        get { workflows.flowDecision }
        set { workflows.flowDecision = newValue }
    }
    var activeSkillRun: LiveSkillRun? {
        get { workflows.activeSkillRun }
        set { workflows.activeSkillRun = newValue }
    }

    var supportsSkillWorkflows: Bool { usesDemoData || macFeatures?.contains("workflows.skills.v1") == true }

    var editsWorkflows: Bool { usesDemoData || macFeatures?.contains("workflows.v2") == true }

    var changesWorkflows: Bool { usesDemoData || macFeatures?.contains("workflows.intent.v1") == true }

    var saysWorkflows: Bool { !usesDemoData && macFeatures?.contains("workflows.say.v1") == true }

    var adjustsWorkflows: Bool { !usesDemoData && macFeatures?.contains("workflows.adjust.v1") == true }

    func openFlowDecision(_ need: NeedRow) async -> String? {
        await workflows.openFlowDecision(need, app: self)
    }

    func openFlowDecision(href: String) async -> String? {
        await workflows.openFlowDecision(href: href, app: self)
    }

    func openFlowDecision(flow: Int, card: Int) async -> String? {
        await workflows.openFlowDecision(flow: flow, card: card, app: self)
    }

    func presentFlowDecision(href: String, current: () -> Bool) async throws {
        try await workflows.presentFlowDecision(href: href, current: current, app: self)
    }

    func workflowPresets(project: String, scope: String?) async throws -> WorkflowPresetsResponse {
        try await workflows.workflowPresets(project: project, scope: scope, app: self)
    }

    func workflowSkillRead(_ run: LiveSkillRun) async throws -> SkillStepSession? {
        try await workflows.workflowSkillRead(run, app: self)
    }

    func workflowSkillAct(_ run: LiveSkillRun, action: SkillStepAction) async throws -> SkillStepActionResponse {
        try await workflows.workflowSkillAct(run, action: action, app: self)
    }

    func workflowList(_ project: String?, _ offset: Int) async throws -> WorkflowList {
        try await workflows.workflowList(project, offset, app: self)
    }

    func workflowOpen(_ project: String, _ id: String) async throws -> WorkflowEdit {
        try await workflows.workflowOpen(project, id, app: self)
    }

    func workflowChange(_ tap: WorkflowTap, _ edit: WorkflowEdit) async throws -> WorkflowTapped {
        try await workflows.workflowChange(tap, edit, app: self)
    }

    func workflowSay(_ ask: WorkflowAsk) async throws -> WorkflowSaid {
        try await workflows.workflowSay(ask, app: self)
    }

    func workflowSay(_ read: WorkflowAskRead) async throws -> WorkflowSaid {
        try await workflows.workflowSay(read, app: self)
    }

    func workflowAdjust(_ ask: WorkflowAdjustAsk) async throws -> WorkflowAdjusted {
        try await workflows.workflowAdjust(ask, app: self)
    }

    func workflowAdjust(_ read: WorkflowAdjustRead) async throws -> WorkflowAdjusted {
        try await workflows.workflowAdjust(read, app: self)
    }

    func workflowPreview(_ input: WorkflowInput) async throws -> WorkflowReview {
        try await workflows.workflowPreview(input, app: self)
    }

    func workflowConfirm(_ input: WorkflowInput, _ review: WorkflowReview) async throws -> WorkflowResult {
        try await workflows.workflowConfirm(input, review, app: self)
    }

    func decideFlow(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?) async -> FlowDecisionResult {
        await workflows.decideFlow(read, choice: choice, note: note, app: self)
    }
}
