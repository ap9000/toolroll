import Foundation
import ToolrollShared

/// A workflow card as `flow.card.read` returns it: what it waits on for this person, and the digest a decision binds.
public struct FlowCardRead: Codable, Equatable, Sendable, Identifiable {
    public var id: String { "\(flow.id):\(card.id)" }
    public struct Flow: Codable, Equatable, Sendable {
        public let id: Int
        public let name: String
        public let project: String
        public let href: String
        public init(id: Int, name: String, project: String, href: String) {
            self.id = id; self.name = name; self.project = project; self.href = href
        }
    }

    public struct Card: Codable, Equatable, Sendable {
        public struct Draft: Codable, Equatable, Sendable {
            public let title: String
            public let text: String
            public init(title: String, text: String) { self.title = title; self.text = text }
        }
        public struct Choose: Codable, Equatable, Sendable {
            public struct Option: Codable, Equatable, Sendable, Identifiable {
                public let choice: Int
                public let label: String
                public var id: Int { choice }
                public init(choice: Int, label: String) { self.choice = choice; self.label = label }
            }
            public let entry: Int
            public let title: String
            public let summary: String
            public let options: [Option]
            /// Whether this zone takes a reply in the person's own words; older consoles don't say, and took one.
            public let reply: Bool
            public init(entry: Int, title: String, summary: String, options: [Option], reply: Bool = true) {
                self.entry = entry; self.title = title; self.summary = summary; self.options = options; self.reply = reply
            }
            private enum CodingKeys: String, CodingKey { case entry, title, summary, options, reply }
            public init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                entry = try c.decode(Int.self, forKey: .entry)
                title = try c.decode(String.self, forKey: .title)
                summary = try c.decode(String.self, forKey: .summary)
                options = try c.decode([Option].self, forKey: .options)
                reply = try c.decodeIfPresent(Bool.self, forKey: .reply) ?? true
            }
        }
        public struct Output: Codable, Equatable, Sendable {
            public let title: String
            public let text: String
            public init(title: String, text: String) { self.title = title; self.text = text }
        }

        public let id: Int
        public let title: String
        public let waiting: String?
        public let stage: String
        public let draft: Draft?
        public let choose: Choose?
        public let outputs: [Output]
        public private(set) var progress: WorkflowProgress? = nil

        public init(id: Int, title: String, waiting: String?, stage: String, draft: Draft?, choose: Choose?, outputs: [Output], progress: WorkflowProgress? = nil) {
            self.progress = progress
            self.id = id; self.title = title; self.waiting = waiting; self.stage = stage
            self.draft = draft; self.choose = choose; self.outputs = outputs
        }
    }

    /// What the card asks of this person: `decide`, `choose`, `reply`, `elsewhere` (done on the Mac) or `none`.
    /// A string, so an ask this build doesn't know reads as elsewhere instead of failing the decode.
    public let ask: String
    public let flow: Flow
    public let card: Card
    public let digest: String
    public let said: String?

    public init(ask: String, flow: Flow, card: Card, digest: String, said: String? = nil) {
        self.ask = ask; self.flow = flow; self.card = card; self.digest = digest; self.said = said
    }

    public var kind: FlowAskKind { FlowAskKind(rawValue: ask) ?? .elsewhere }
}

public enum FlowAskKind: String, Sendable {
    case decide, choose, reply, elsewhere, none
}

public enum FlowDecisionChoice: Equatable, Sendable {
    case approve
    case sendBack
    case option(FlowCardRead.Card.Choose.Option)
    case reply(String)

    var decideWord: String? {
        switch self {
        case .approve: "approve"
        case .sendBack: "send-back"
        default: nil
        }
    }
}

public struct FlowActResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let said: String?
    public init(ok: Bool, said: String?) { self.ok = ok; self.said = said }
}

/// `/flows/3?card=6` → the flow and card (the link every flow ask and deck card carries).
public func flowCardRef(_ href: String?) -> (flow: Int, card: Int)? {
    AlertTarget.cardReference(href)
}

/// The params each call sends, exactly (nil fields are omitted).
struct FlowCardParams: Encodable, Sendable {
    var questions: Bool? = nil
    let flow: Int
    let card: Int
}

struct FlowChallengeParams: Encodable, Sendable {
    let verb = "flow"
    let action: String
    let flow: Int
    let card: Int
    let digest: String
    let decision: String?
    let note: String?
    let entry: Int?
    let choice: Int?
    let label: String?
}

struct FlowDecideParams: Encodable, Sendable {
    let flow: Int
    let card: Int
    let digest: String
    let decision: String
    let note: String?
    let challenge: String
    let idempotencyKey: String
    let assertion: WebAuthnAssertion
}

struct FlowChooseParams: Encodable, Sendable {
    let flow: Int
    let card: Int
    let digest: String
    let entry: Int
    let choice: Int?
    let label: String?
    let note: String?
    let challenge: String
    let idempotencyKey: String
    let assertion: WebAuthnAssertion
}

extension FlowDecisionChoice {
    /// The challenge for exactly this card, digest and decision.
    func challengeParams(_ read: FlowCardRead, note: String?) -> FlowChallengeParams {
        switch self {
        case .approve, .sendBack:
            return FlowChallengeParams(action: "decide", flow: read.flow.id, card: read.card.id, digest: read.digest, decision: decideWord,
                                       note: note, entry: nil, choice: nil, label: nil)
        case .option(let option):
            return FlowChallengeParams(action: "choose", flow: read.flow.id, card: read.card.id, digest: read.digest, decision: nil,
                                       note: nil, entry: read.card.choose?.entry, choice: option.choice, label: option.label)
        case .reply(let words):
            return FlowChallengeParams(action: "choose", flow: read.flow.id, card: read.card.id, digest: read.digest, decision: nil,
                                       note: words, entry: read.card.choose?.entry, choice: nil, label: nil)
        }
    }
}

/// Decides exactly the card on screen: a challenge for its digest and decision, a live passkey, then the act. A card
/// the Mac reports as changed comes back read again, and nothing was decided.
public enum FlowDecisionRunner {
    public enum Outcome: Equatable, Sendable {
        case done(String)
        case changed(FlowCardRead)
    }

    // Present synchronously with the last pairing check so a switch cannot retarget the sheet.
    @MainActor
    public static func open(
        flow: Int, card: Int, currentScope: () -> String?,
        readCard: @MainActor (String) async throws -> FlowCardRead,
        readSkill: @MainActor (String) async throws -> SkillStepSession?,
        present: (FlowCardRead, SkillStepSession?, String) -> Void
    ) async -> String? {
        do {
            try await presentCard(flow: flow, card: card, currentScope: currentScope,
                                  readCard: readCard, readSkill: readSkill, present: present)
            return nil
        } catch CompanionMacRoutingError.notActive {
            return nil
        } catch is CancellationError {
            return nil
        } catch {
            return (error as? CompanionRPCError)?.message ?? "Couldn't read that card. Try again."
        }
    }

    // Alert routing needs the original connection error to decide whether to keep waiting.
    @MainActor
    public static func presentCard(
        flow: Int, card: Int, currentScope: () -> String?,
        readCard: @MainActor (String) async throws -> FlowCardRead,
        readSkill: @MainActor (String) async throws -> SkillStepSession?,
        present: (FlowCardRead, SkillStepSession?, String) -> Void
    ) async throws {
        guard !Task.isCancelled, let scope = currentScope() else { throw CancellationError() }
        func checkScope() throws {
            guard !Task.isCancelled, scope == currentScope() else { throw CancellationError() }
        }
        do {
            let read = try await readCard(scope)
            try checkScope()
            guard read.flow.id == flow, read.card.id == card else {
                throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "This workflow card changed. Refresh and try again.")
            }
            let session = try await readSkill(scope)
            try checkScope()
            present(read, session, scope)
        } catch {
            try checkScope()
            throw error
        }
    }

    @MainActor
    public static func run(
        _ read: FlowCardRead,
        choice: FlowDecisionChoice,
        note: String?,
        source: any CompanionDataSource,
        idempotencyKey: String = UUID().uuidString.lowercased(),
        submissions: SignedSubmissions? = nil,
        allowSession: () -> Bool = { true },
        current: () -> Bool = { true },
        confirm: (ApprovalChallengeResponse) async throws -> WebAuthnAssertion
    ) async throws -> Outcome {
        let note = FeedbackNote(note ?? "").optionalText
        do {
            let response = try await (submissions ?? SignedSubmissions()).submit(
                choice.challengeParams(read, note: note), key: idempotencyKey, allowSession: allowSession,
                challenge: { try await source.flowChallenge(read, choice: choice, note: note) },
                confirm: confirm
            ) { signed in
                guard current(), !Task.isCancelled else { throw CancellationError() }
                return try await source.flowAct(read, choice: choice, note: note, challenge: signed.challenge,
                                                idempotencyKey: signed.key, assertion: signed.assertion)
            }
            return .done(response.said ?? "Done.")
        } catch let rpc as CompanionRPCError where rpc.code == ApprovalCopy.changed {
            return .changed(try await source.flowCard(flow: read.flow.id, card: read.card.id))
        }
    }
}

public enum FlowDecisionCopy {
    public static let onMac = "Decide this on your Mac"
    public static let changed = "This card changed. Here's how it stands now; nothing was decided."
}

/// A source without flow cards (an older Mac, a test double) says to decide on the Mac.
public extension CompanionDataSource {
    func flowCard(flow: Int, card: Int) async throws -> FlowCardRead {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "\(FlowDecisionCopy.onMac).")
    }
    func flowChallenge(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?) async throws -> ApprovalChallengeResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "\(FlowDecisionCopy.onMac).")
    }
    func flowAct(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?, challenge: String, idempotencyKey: String,
                 assertion: WebAuthnAssertion) async throws -> FlowActResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "\(FlowDecisionCopy.onMac).")
    }
}

extension LiveCompanionSource {
    public func flowCard(flow: Int, card: Int) async throws -> FlowCardRead {
        try await client.call("flow.card.read", params: FlowCardParams(questions: true, flow: flow, card: card))
    }

    public func flowChallenge(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?) async throws -> ApprovalChallengeResponse {
        try await client.call("approval.challenge", params: choice.challengeParams(read, note: note))
    }

    public func flowAct(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?, challenge: String, idempotencyKey: String,
                        assertion: WebAuthnAssertion) async throws -> FlowActResponse {
        switch choice {
        case .approve, .sendBack:
            return try await client.call("flow.card.decide", params: FlowDecideParams(
                flow: read.flow.id, card: read.card.id, digest: read.digest, decision: choice.decideWord!, note: note,
                challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion))
        case .option(let option):
            return try await client.call("flow.card.choose", params: FlowChooseParams(
                flow: read.flow.id, card: read.card.id, digest: read.digest, entry: read.card.choose?.entry ?? 0, choice: option.choice,
                label: option.label, note: nil, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion))
        case .reply(let words):
            return try await client.call("flow.card.choose", params: FlowChooseParams(
                flow: read.flow.id, card: read.card.id, digest: read.digest, entry: read.card.choose?.entry ?? 0, choice: nil,
                label: nil, note: words, challenge: challenge, idempotencyKey: idempotencyKey, assertion: assertion))
        }
    }
}

/// The demo's one workflow decision: a reply to approve or send back.
public enum CompanionDemoFlow {
    private static let sample = HomeSample.current
    public static let href = "/flows/3?card=6"
    public static let read = FlowCardRead(
        ask: sample == .workflowMerge || sample == .workflowTwo ? "none" : "decide",
        flow: .init(id: 3, name: "Customer replies", project: "web-console", href: "/flows/3"),
        card: .init(id: 6, title: "Refund for order 42?", waiting: "Waiting for you to approve or send it back", stage: "approve",
                    draft: .init(title: "Write the reply", text: "Hi Priya,\n\nSorry about that! We've refunded the duplicate charge for order 42; it should be back on your card within 5 days.\n\nThe team"),
                    choose: nil, outputs: [],
                    progress: sample.flatMap { [.workflow, .workflowMerge, .workflowTwo].contains($0) ? .sample($0) : nil }),
        digest: "demo-flow-6")

    /// A request at a step that asks questions (DemoSkillSteps).
    public static let skill = FlowCardRead(
        ask: "elsewhere",
        flow: .init(id: 12, name: "New Feature", project: "web-console", href: "/flows/12"),
        card: .init(id: 48, title: "Reply while offline", waiting: "Questions for you", stage: "grill-me", draft: nil, choose: nil,
                    outputs: [.init(title: "Research", text: "Threads are already cached on the phone. Replies are sent one at a time and lost if the Mac can't be reached.")]),
        digest: "demo-flow-48")

    public static let need = NeedRow(id: "flow:6", title: "Refund for order 42?", href: href, project: "web-console", age: "19m",
                                     state: .needs, ask: .flow, group: .decide, reason: nil,
                                     line: "Customer replies: Waiting for you to approve or send it back",
                                     action: NeedAction(label: "Open the card", href: href))
}

extension DemoCompanionSource {
    public func flowCard(flow: Int, card: Int) async throws -> FlowCardRead {
        if flow == CompanionDemoFlow.skill.flow.id, card == CompanionDemoFlow.skill.card.id { return CompanionDemoFlow.skill }
        guard flow == CompanionDemoFlow.read.flow.id, card == CompanionDemoFlow.read.card.id else {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: "That card isn't in this workflow.")
        }
        return CompanionDemoFlow.read
    }

    public func flowChallenge(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?) async throws -> ApprovalChallengeResponse {
        let wording: String
        switch choice {
        case .approve: wording = "Approve \u{201C}\(read.card.title)\u{201D} in \(read.flow.name)"
        case .sendBack: wording = "Send back \u{201C}\(read.card.title)\u{201D} in \(read.flow.name)"
        case .option(let option): wording = "Choose \u{201C}\(option.label)\u{201D} for \u{201C}\(read.card.title)\u{201D}"
        case .reply: wording = "Reply to \u{201C}\(read.card.title)\u{201D}"
        }
        return ApprovalChallengeResponse(
            challenge: "ZGVtby1jaGFsbGVuZ2U", rpId: "toolroll.dev",
            allowCredentials: [PasskeyCredentialDescriptor(id: "ZGVtby1jcmVk", type: "public-key")],
            userVerification: "required", verb: "flow", wording: wording,
            expiresAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(120)),
            freshApproved: false, freshUntil: nil,
            binding: ChallengeBinding(verb: "flow", taskId: "flow:\(read.card.id)", runId: nil, receiptDigest: nil, publish: nil, sawDigest: read.digest))
    }

    public func flowAct(_ read: FlowCardRead, choice: FlowDecisionChoice, note: String?, challenge: String, idempotencyKey: String,
                        assertion: WebAuthnAssertion) async throws -> FlowActResponse {
        switch choice {
        case .approve: return FlowActResponse(ok: true, said: "Approved. Moved to Email it.")
        case .sendBack: return FlowActResponse(ok: true, said: "Sent back.")
        case .option, .reply: return FlowActResponse(ok: true, said: "Sent.")
        }
    }
}

private struct WorkflowQuery: Encodable, Sendable {
    let project: String?
    let offset: Int
}

private struct WorkflowParams: Encodable, Sendable {
    let workflow: WorkflowInput
    var verb: String?
    var action: String?
    var digest: String?
    var nonce: String?
    var challenge: String?
    var assertion: WebAuthnAssertion?
    var idempotencyKey: String?
}

private struct WorkflowTapParams: Encodable, Sendable {
    let change: WorkflowTap
    let idempotencyKey: String
}

private struct WorkflowPresetsQuery: Encodable, Sendable {
    let project: String?
}

private struct WorkflowSkillActParams: Encodable, Sendable {
    let flow: Int
    let card: Int
    let action: SkillStepAction
}

extension DemoCompanionSource {
    public func workflowOpen(project: String, id: String) async throws -> WorkflowEdit {
        return try WorkflowEdit.example(id)
    }
    public func workflowPresets(project: String?) async throws -> WorkflowPresetsResponse {
        WorkflowPresetsResponse(presets: WorkflowPresetSummary.builtInPresets)
    }
    public func workflowSkillRead(flow: Int, card: Int) async throws -> SkillStepReadResponse {
        guard flow == CompanionDemoFlow.skill.flow.id, card == CompanionDemoFlow.skill.card.id else { return SkillStepReadResponse(session: nil) }
        return SkillStepReadResponse(session: await DemoSkillSteps.shared.session)
    }
    public func workflowSkillAct(flow: Int, card: Int, action: SkillStepAction) async throws -> SkillStepActionResponse {
        await DemoSkillSteps.shared.act(action)
    }
}

public extension CompanionDataSource {
    func workflowOpen(project: String, id: String) async throws -> WorkflowEdit {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Open this workflow on your Mac.")
    }
    func workflowList(project: String?, offset: Int) async throws -> WorkflowList {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Open this workflow on your Mac.")
    }
    func workflowSay(_ ask: WorkflowAsk) async throws -> WorkflowSaid {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Open this workflow on your Mac.")
    }
    func workflowSay(_ read: WorkflowAskRead) async throws -> WorkflowSaid {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Open this workflow on your Mac.")
    }
    func workflowAdjust(_ ask: WorkflowAdjustAsk) async throws -> WorkflowAdjusted {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Open this workflow on your Mac.")
    }
    func workflowAdjust(_ read: WorkflowAdjustRead) async throws -> WorkflowAdjusted {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Open this workflow on your Mac.")
    }
    func taskWorkflows(project: String, before: Int?) async throws -> NewTaskOptions { throw CancellationError() }
    func saveTaskWorkflows(_ change: NewTaskOptions.Change) async throws { throw CancellationError() }
    func workflowPresets(project: String?) async throws -> WorkflowPresetsResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Open this workflow on your Mac.")
    }
    func workflowSkillRead(flow: Int, card: Int) async throws -> SkillStepReadResponse {
        SkillStepReadResponse(session: nil)
    }
    func workflowSkillAct(flow: Int, card: Int, action: SkillStepAction) async throws -> SkillStepActionResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to answer this step.")
    }
    func workflowChange(_ tap: WorkflowTap, key: String) async throws -> WorkflowTapped {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Update Toolroll on your Mac to change this here.")
    }
    func workflowPreview(_ input: WorkflowInput) async throws -> WorkflowReview {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Open this workflow on your Mac.")
    }
    func workflowChallenge(_ input: WorkflowInput, review: WorkflowReview) async throws -> ApprovalChallengeResponse {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Open this workflow on your Mac.")
    }
    func workflowConfirm(_ input: WorkflowInput, review: WorkflowReview, challenge: String, assertion: WebAuthnAssertion) async throws -> WorkflowResult {
        throw CompanionRPCError(code: CompanionRPCError.unsupported, message: "Open this workflow on your Mac.")
    }
}

extension LiveCompanionSource {
    public func taskWorkflows(project: String, before: Int?) async throws -> NewTaskOptions {
        struct Query: Encodable { let project: String; let before: Int? }
        return try await client.call("task.workflows", params: Query(project: project, before: before))
    }

    public func saveTaskWorkflows(_ change: NewTaskOptions.Change) async throws {
        struct Reply: Decodable { let ok: Bool }
        let reply: Reply = try await client.call("task.workflows.save", params: change)
        guard reply.ok else { throw CompanionRPCError(code: "refused", message: "Reload New task and try again.") }
    }

    public func workflowList(project: String?, offset: Int) async throws -> WorkflowList {
        try await client.call("workflow.list", params: WorkflowQuery(project: project, offset: offset))
    }
    public func workflowOpen(project: String, id: String) async throws -> WorkflowEdit {
        try await client.call("workflow.open", params: ["project": project, "id": id])
    }
    public func workflowSay(_ ask: WorkflowAsk) async throws -> WorkflowSaid { try await client.call("workflow.say", params: ["say": ask]) }
    public func workflowSay(_ read: WorkflowAskRead) async throws -> WorkflowSaid { try await client.call("workflow.say", params: ["say": read]) }
    public func workflowAdjust(_ ask: WorkflowAdjustAsk) async throws -> WorkflowAdjusted { try await client.call("workflow.adjust", params: ["ask": ask]) }
    public func workflowAdjust(_ read: WorkflowAdjustRead) async throws -> WorkflowAdjusted { try await client.call("workflow.adjust", params: ["ask": read]) }
    public func workflowPresets(project: String?) async throws -> WorkflowPresetsResponse {
        try await client.call("workflow.presets", params: WorkflowPresetsQuery(project: project))
    }
    public func workflowSkillRead(flow: Int, card: Int) async throws -> SkillStepReadResponse {
        try await client.call("workflow.skill.read", params: FlowCardParams(flow: flow, card: card))
    }
    public func workflowSkillAct(flow: Int, card: Int, action: SkillStepAction) async throws -> SkillStepActionResponse {
        try await client.call("workflow.skill.act", params: WorkflowSkillActParams(flow: flow, card: card, action: action))
    }
    public func workflowChange(_ tap: WorkflowTap, key: String) async throws -> WorkflowTapped {
        try await client.call("workflow.change", params: WorkflowTapParams(change: tap, idempotencyKey: key))
    }
    public func workflowPreview(_ input: WorkflowInput) async throws -> WorkflowReview {
        do { return try await client.call("workflow.preview", params: WorkflowParams(workflow: input)) }
        catch let error as CompanionRPCError where error.code == "invalid_params" {
            if input.edit == nil, let issue = try? JSONDecoder().decode(WorkflowFieldError.self, from: Data(error.message.utf8)) { throw issue }
            throw error
        }
    }
    public func workflowChallenge(_ input: WorkflowInput, review: WorkflowReview) async throws -> ApprovalChallengeResponse {
        try await client.call("approval.challenge", params: WorkflowParams(workflow: input, verb: "flow", action: "workflow",
            digest: review.digest, nonce: review.nonce))
    }
    public func workflowConfirm(_ input: WorkflowInput, review: WorkflowReview, challenge: String, assertion: WebAuthnAssertion) async throws -> WorkflowResult {
        try await client.call("workflow.confirm", params: WorkflowParams(workflow: input, digest: review.digest,
            nonce: review.nonce, challenge: challenge, assertion: assertion, idempotencyKey: UUID().uuidString.lowercased()))
    }
}

/// A saved workflow's own refusal, in the Mac's words. Any other error stays as it is.
public func workflowIssue(_ error: CompanionRPCError) -> any Error {
    if error.code == "refused" { return WorkflowEditError(said: error.message, onMac: true) }
    if let issue = try? JSONDecoder().decode(WorkflowEditError.self, from: Data(error.message.utf8)) { return issue }
    if ["changed", "stale", "invalid_params"].contains(error.code) { return WorkflowEditError(said: error.message) }
    return error
}

/// What a save that failed comes to. A `WorkflowEditError` is known not to have saved, and says why. Anything else may
/// have been: it was sent (`sent`), and no answer to it came back.
public func workflowSaveFailure(_ error: any Error, sent: Bool) -> any Error {
    if error is WorkflowEditError { return error }
    // Face ID was closed before anything went out. Later, stopping the wait doesn't stop the Mac.
    if error is CancellationError { return sent ? CompanionConnectionError.closed : error }
    if let local = error as? ApprovalLocalRefusal { return WorkflowEditError(said: local.message) }
    if sent, ApprovalKeyLedger.outcomeUnknownToPhone(error) || !(error is CompanionRPCError) { return error }
    if let rpc = error as? CompanionRPCError {
        let issue = workflowIssue(rpc)
        if issue is WorkflowEditError { return issue }
        if ["not_allowed", "not_approver"].contains(rpc.code), !rpc.message.isEmpty { return WorkflowEditError(said: rpc.message) }
        return WorkflowEditError(said: "Your Mac couldn’t save this. Try again.")
    }
    return WorkflowEditError(said: "Couldn’t reach your Mac. Nothing was saved.")
}
