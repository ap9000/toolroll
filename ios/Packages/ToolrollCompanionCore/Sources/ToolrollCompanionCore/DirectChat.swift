import CryptoKit
import Foundation
import ToolrollShared

public typealias SessionView = ToolrollShared.SessionView
public typealias SessionViewPendingPrompt = ToolrollShared.SessionViewPendingPrompt
public typealias SessionViewWords = ToolrollShared.SessionViewWords

public struct DirectCard: Codable, Equatable, Sendable {
    public let receipt: String?
    public let message: String?
    public let agent: String?
    public let reply: Bool
    public let queued: Bool?
    public let held: Bool?
    public let stamp: String?
    public let threadId: String?

    public var awaitingReceipt: Bool {
        reply && threadId != nil && (receipt == nil || receipt == "sent" || receipt == "received" || receipt == "held")
    }

    public var queueState: String? {
        if held == true { return "Held" }
        if queued == true { return "Waiting" }
        return nil
    }
}

public struct DirectChatSummary: Decodable, Equatable, Identifiable, Sendable {
    public private(set) var seen: Bool?
    public let id: String
    public let agent: String
    public let title: String
    public let project: String
    public let changed: Int
    public let readOnly: Bool
    public private(set) var live: ThreadLive?
    public let sessionView: SessionView?

    var excludingProgress: Self {
        var copy = self
        if live?.state == "running", threadStatus == .working {
            copy.live?.activity = nil
            copy.live?.signalAt = nil
        }
        return copy
    }

    public init(
        id: String,
        agent: String,
        title: String,
        project: String,
        changed: Int = 0,
        readOnly: Bool = false,
        live: ThreadLive? = nil,
        sessionView: SessionView? = nil
    ) {
        self.id = id
        self.agent = agent
        self.title = title
        self.project = project
        self.changed = changed
        self.readOnly = readOnly
        self.live = live
        self.sessionView = sessionView
    }
}

public struct DirectTurn: Decodable, Sendable, Identifiable {
    public let turnId: String?
    public let secretCard: DirectChatSecretCard?
    public let id: Int
    public let agent: String?
    public let origin: String?
    public let receipt: String?
    public let prompt: String
    public let reply: String
    public let failedPatch: String?
    public let problem: String?
    public let retryable: Bool?
    public let status: String
    public let truncated: Bool

    public init(
        id: Int,
        turnId: String? = nil,
        secretCard: DirectChatSecretCard? = nil,
        agent: String? = nil,
        origin: String? = nil,
        receipt: String? = nil,
        prompt: String,
        reply: String,
        failedPatch: String? = nil,
        problem: String? = nil,
        retryable: Bool? = nil,
        status: String = "completed",
        truncated: Bool = false
    ) {
        self.id = id
        self.turnId = turnId
        self.secretCard = secretCard
        self.agent = agent
        self.origin = origin
        self.receipt = receipt
        self.prompt = prompt
        self.reply = reply
        self.failedPatch = failedPatch
        self.problem = problem
        self.retryable = retryable
        self.status = status
        self.truncated = truncated
    }

    // Older Macs used the problem field for a normal stop. A spending limit is still a problem.
    public var stoppedByUser: Bool {
        (receipt == "stopped" || status == "stopped") && (problem == nil || problem == "Stopped")
    }
}

public struct DirectSnapshot: Decodable, Sendable {
    public private(set) var opening: String?
    public let chat: DirectChatSummary
    public let version: String
    public let running: Bool
    public let stopping: Bool
    public let activity: String?
    public let waitingOrigin: String?
    public let waiting: String?
    public let held: Bool
    public let holdReason: String?
    public let earlier: Bool
    public let turns: [DirectTurn]
    public let sessionView: SessionView?
    public let guardrails: DirectChatGuardrails?

    public init(
        chat: DirectChatSummary,
        version: String,
        running: Bool = false,
        stopping: Bool = false,
        activity: String? = nil,
        waitingOrigin: String? = nil,
        waiting: String? = nil,
        held: Bool = false,
        holdReason: String? = nil,
        earlier: Bool = false,
        turns: [DirectTurn],
        sessionView: SessionView? = nil,
        guardrails: DirectChatGuardrails? = nil
    ) {
        self.chat = chat
        self.version = version
        self.running = running
        self.stopping = stopping
        self.activity = activity
        self.waitingOrigin = waitingOrigin
        self.waiting = waiting
        self.held = held
        self.holdReason = holdReason
        self.earlier = earlier
        self.turns = turns
        self.sessionView = sessionView
        self.guardrails = guardrails
    }
}

public struct DirectTerminalStartResult: Decodable, Equatable, Sendable {
    public let ok: Bool
    public let terminalId: String?
    public let threadId: String?
    public let alreadyOpen: Bool?
    public let waiting: Bool?
    public let error: String?
    public let sessionView: SessionView?

    public init(
        ok: Bool,
        terminalId: String? = nil,
        threadId: String? = nil,
        alreadyOpen: Bool? = nil,
        waiting: Bool? = nil,
        error: String? = nil,
        sessionView: SessionView? = nil
    ) {
        self.ok = ok
        self.terminalId = terminalId
        self.threadId = threadId
        self.alreadyOpen = alreadyOpen
        self.waiting = waiting
        self.error = error
        self.sessionView = sessionView
    }
}

public struct DirectTerminalCloseResult: Decodable, Equatable, Sendable {
    public let ok: Bool
    public let closed: Bool
    public let sessionView: SessionView?

    public init(ok: Bool, closed: Bool, sessionView: SessionView? = nil) {
        self.ok = ok
        self.closed = closed
        self.sessionView = sessionView
    }
}

public enum DirectRead: Decodable, Sendable {
    case unchanged
    case changed(DirectSnapshot)

    private enum Keys: CodingKey { case unchanged }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        if try c.decodeIfPresent(Bool.self, forKey: .unchanged) == true {
            self = .unchanged
        } else {
            self = .changed(try DirectSnapshot(from: decoder))
        }
    }
}

public struct DirectDiff: Decodable, Sendable {
    public let files: [ResultDiffFileBody]
    public let truncated: Bool
}

public enum DirectChat {
    public static let liveFeature = "threads.live.v1"
    public static let feature = "chat.direct.v1"
    public static let secretFeature = "chat.direct.secret.v1"
    /// `/secret`, and a Mac that asks about a key in a message instead of refusing it.
    public static let secretEntryFeature = "chat.direct.secret.entry.v1"

    /// A Mac that lists 1Password's items for the phone and takes one in place of a value.
    public static let onePasswordFeature = "chat.direct.secret.onepassword.v1"

    /// How a message goes to a Mac that can ask about a key in it.
    public struct Asking: Sendable {
        /// The Mac's own yes for exactly this message, once the person chose "Send anyway".
        public let sendAnyway: String?
        public var secretProof: String?
        public init(sendAnyway: String? = nil) { self.sendAnyway = sendAnyway }
    }

    /// What one message is known by while its outcome is unclear. The words may hold a key, so they aren't kept for it.
    public static func messageStamp(_ message: String) -> String {
        SHA256.hash(data: Data(message.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// Tracks whether the displayed Direct Chat snapshot came from an authoritative Mac read bound to the exact
    /// `(pairing, connectionGeneration, readRevision)` currently active on screen.
    ///
    /// Cached snapshots render immediately while keeping drafts editable, whereas Send, Retry, and Stop stay disabled
    /// until an authoritative read confirms the conversation's live state (including any held follow-up). Any reconnect
    /// (quiet or visible), leaving the conversation, read error, or access change immediately invalidates authority
    /// until a fresh authoritative read re-establishes it.
    public struct Authority: Equatable, Sendable {
        public struct Context: Equatable, Sendable {
            public let pairing: String
            public let connectionGeneration: UInt64
            public let readRevision: UInt64

            public init(pairing: String, connectionGeneration: UInt64, readRevision: UInt64) {
                self.pairing = pairing
                self.connectionGeneration = connectionGeneration
                self.readRevision = readRevision
            }
        }

        public struct Grant: Equatable, Sendable {
            public let context: Context
            public let version: String?

            public init(context: Context, version: String?) {
                self.context = context
                self.version = version
            }
        }

        public private(set) var grant: Grant?
        public private(set) var readRevision: UInt64 = 0

        public init() {}

        /// True only when an unrevoked grant exists AND matches `current` `(pairing, connectionGeneration, readRevision)`.
        public func isAuthoritative(for current: Context?) -> Bool {
            guard let grant, let current else { return false }
            return grant.context == current
        }

        /// Builds the live binding context for the active pairing and connection generation.
        public func currentContext(pairing: String?, connectionGeneration: UInt64) -> Context? {
            guard let pairing, !pairing.isEmpty else { return nil }
            return Context(pairing: pairing, connectionGeneration: connectionGeneration, readRevision: readRevision)
        }

        /// Marks the displayed snapshot as cached/unverified and advances `readRevision`.
        public mutating func showCached() {
            grant = nil
            readRevision &+= 1
        }

        /// Version token to send on `chat.direct.read`: `nil` unless we hold a valid grant for `current`, so any
        /// cold open, reconnect (quiet or not), or return to the conversation forces a full authoritative snapshot.
        public func readVersion(pushed: Bool, for current: Context?) -> String? {
            guard pushed, isAuthoritative(for: current), let version = grant?.version, !version.isEmpty else { return nil }
            return version
        }

        /// Records an authoritative `.changed(snapshot)` read ONLY if `captured` still matches `current`
        /// `(pairing, connectionGeneration, readRevision)` and the snapshot carries a live version (unless demo mode).
        @discardableResult
        public mutating func confirm(
            _ snapshot: DirectSnapshot,
            captured: Context,
            current: Context?,
            allowEmptyVersion: Bool = false
        ) -> Bool {
            guard let current, captured == current else {
                grant = nil
                return false
            }
            guard allowEmptyVersion || !snapshot.version.isEmpty else {
                grant = nil
                return false
            }
            grant = Grant(context: current, version: snapshot.version.isEmpty ? nil : snapshot.version)
            return true
        }

        /// Invalidates authority (disconnect, quiet reconnect, background, leaving conversation, read error, or access
        /// change) and advances `readRevision` so no earlier in-flight read or pre-unlock dispatch grant can apply.
        public mutating func invalidate() {
            grant = nil
            readRevision &+= 1
        }

        /// True only when Send, Retry, and Stop may act on this conversation right now.
        public func canAct(
            context current: Context?,
            connected: Bool,
            active: Bool,
            busy: Bool,
            readError: String?,
            readOnly: Bool
        ) -> Bool {
            connected && active && !busy && readError == nil && !readOnly && isAuthoritative(for: current)
        }

        /// Captures a dispatch grant at tap time, or returns `nil` if the conversation is not authoritative right now.
        public func dispatchGrant(
            context current: Context?,
            connected: Bool,
            active: Bool,
            busy: Bool,
            readError: String?,
            readOnly: Bool
        ) -> Grant? {
            guard canAct(context: current, connected: connected, active: active, busy: busy, readError: readError, readOnly: readOnly) else {
                return nil
            }
            return grant
        }

        /// Revalidates a dispatch grant immediately before sending an RPC (including after an asynchronous passkey
        /// unlock or connection retry). Fails closed if pairing, connection generation, read revision, snapshot
        /// version, active state, or read-only status changed in between.
        public func admitsDispatch(
            _ captured: Grant,
            current: Context?,
            connected: Bool,
            active: Bool,
            readError: String?,
            readOnly: Bool
        ) -> Bool {
            guard connected, active, readError == nil, !readOnly,
                  let current, let grant,
                  grant == captured,
                  captured.context == current
            else { return false }
            return true
        }
    }

    /// Controls whether a Direct Chat screen may issue automatic reads.
    ///
    /// A refusal (`not_found`, `denied`, `not_allowed`, `standing_revoked`, `not_approver`) is terminal for that
    /// attempt: no automatic re-request runs when access generations, live ticks, refresh ticks, or push state
    /// change. Automatic reads resume ONLY after an explicit user retry (`requestManualRetry()`) or a genuine access
    /// change (`noteAccessChanged(currentScope:threadListedByMac:)`).
    public struct ReadLifecycle: Equatable, Sendable {
        public private(set) var isRefused = false
        public private(set) var refusedScope: String?
        public private(set) var revision: UInt64 = 0

        public init() {}

        /// SwiftUI `.task(id:)` identity for automatic `chat.direct.read` execution, or `nil` while inactive,
        /// disconnected, or terminally refused. Deliberately omits `directAccessGeneration` so purges never loop.
        public func taskID(
            active: Bool,
            connected: Bool,
            scope: String?,
            connectionGeneration: UInt64,
            liveThreadsTick: Int,
            refreshTick: Int,
            pushesThreads: Bool
        ) -> String? {
            guard active, connected, !isRefused else { return nil }
            return "\(scope ?? "")-\(connectionGeneration)-\(revision)-\(liveThreadsTick)-\(refreshTick)-\(pushesThreads)"
        }

        /// Marks the current attempt terminally refused until explicit retry or genuine access change.
        public mutating func noteRefusal(scope: String?) {
            isRefused = true
            refusedScope = scope
        }

        /// Explicit user retry (Try again / Retry / pull-to-refresh).
        public mutating func requestManualRetry() {
            isRefused = false
            refusedScope = nil
            revision &+= 1
        }

        /// Triggers a normal refresh after a successful local mutation (send/stop). Never overrides a terminal refusal.
        public mutating func requestRefresh() {
            guard !isRefused else { return }
            revision &+= 1
        }

        /// Clears terminal refusal ONLY on a genuine access change: pairing changed, or a fresh authoritative list
        /// from the Mac now includes this thread again.
        public mutating func noteAccessChanged(currentScope: String?, threadListedByMac: Bool) {
            guard isRefused else { return }
            if currentScope != refusedScope || threadListedByMac {
                isRefused = false
                refusedScope = nil
                revision &+= 1
            }
        }

        /// Records an authoritative read succeeding.
        public mutating func noteAuthorizedRead() {
            isRefused = false
            refusedScope = nil
        }
    }

    /// A navigation choice supersedes any start still waiting for the Mac.
    public struct Selection {
        public init() {}
        public private(set) var generation = 0
        public var id: String? { didSet { generation += 1 } }

        public mutating func openLead() { id = nil }

        public mutating func started(_ chat: String, at ticket: Int) {
            if id == nil, ticket == generation { id = chat }
        }
    }

    /// A saved card can be started once. Recover its device-scoped receipt even after an app restart.
    public static func cardKey(_ id: Int, stamp: String) -> String {
        let digest = SHA256.hash(data: Data("chat.direct.start/\(id)/\(stamp)".utf8))
        return digest.withUnsafeBytes { UUID(uuid: $0.loadUnaligned(as: uuid_t.self)).uuidString.lowercased() }
    }

    @MainActor
    public static func follow(pushed: Bool = false, visible: () -> Bool, read: (String?) async throws -> DirectRead,
                              update: (DirectSnapshot) -> Void,
                              wait: () async throws -> Void = { try await Task.sleep(for: .seconds(1)) }) async throws {
        var current: DirectSnapshot?
        var dropped = 0
        while visible(), !Task.isCancelled {
            let result: DirectRead
            do {
                result = try await read(current?.version)
                dropped = 0
            } catch {
                // A dropped connection mid-reply reconnects by itself. The Mac's own refusal is final.
                dropped += 1
                guard current?.running == true, !(error is CompanionRPCError), !(error is CancellationError), dropped < 10 else { throw error }
                try await wait()
                continue
            }
            guard visible(), !Task.isCancelled else { return }
            if case .changed(let next) = result {
                current = next
                update(next)
            }
            let keepPolling = current?.running == true
                || current?.sessionView?.open == true
                || current?.sessionView?.isWaitingToSwitch == true
            guard !pushed, keepPolling else { return }
            try await wait()
        }
    }

    public static func url(_ id: String, consoleUrl: String?) -> URL? {
        guard id.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil,
              let base = CompanionHandoff.chatURL(consoleUrl: consoleUrl, thread: .lead) else { return nil }
        return base.deletingLastPathComponent().appending(path: "direct-chats").appending(path: id)
    }
}

private struct DirectList: Decodable { let chats: [DirectChatSummary] }
private struct DirectResult: Decodable { let threadId: String }
private struct DirectStart: Encodable { let card: Int; let stamp: String; let idempotencyKey: String }
private struct DirectSend: Encodable {
    let threadId: String
    let message: String
    let idempotencyKey: String
    let askSecrets: Bool?
    let sendAnyway: String?
    let secretProof: String?
}
private struct DirectSent: Decodable { let threadId: String?; let turnId: String?; let error: String?; let pastedSecret: DirectChatPastedSecret? }
private struct DirectTerminalCommitParams: Encodable {
    let operation: String
    let scopeDigest: String
    let challenge: String
    let assertion: WebAuthnAssertion
    let wait: Bool?
}

public extension CompanionDataSource {
    func directList() async throws -> [DirectChatSummary] { throw Self.workUnsupported }
    func directRead(_ id: String, version: String?) async throws -> DirectRead { throw Self.workUnsupported }
    func directDiff(_ id: String) async throws -> DirectDiff { throw Self.workUnsupported }
    func directStart(card: Int, stamp: String, key: String) async throws -> String { throw Self.workUnsupported }
    func directSend(_ id: String, message: String, key: String, asking: DirectChat.Asking?) async throws -> DirectChatStartedResponse { throw Self.workUnsupported }
    func directStop(_ id: String) async throws { throw Self.workUnsupported }
    func directTerminalChallenge(_ id: String) async throws -> PhoneTerminalReview { throw Self.workUnsupported }
    func directTerminalCommit(review: PhoneTerminalReview, assertion: WebAuthnAssertion, wait: Bool) async throws -> DirectTerminalStartResult { throw Self.workUnsupported }
    func directTerminalClose(_ id: String) async throws -> DirectTerminalCloseResult { throw Self.workUnsupported }
}

/// Whether the system's own sheet (a passkey, Face ID, the camera prompt) is over the app. A passkey sheet answers while
/// it's still leaving and the scene is still inactive, so it counts as up until the scene settles: what the person was
/// doing stays theirs through it. Leaving the app settles it too.
public struct SystemSheet: Equatable, Sendable {
    public private(set) var isUp = false
    private var answered = false
    private var inactive = false

    public init() {}

    public mutating func present() {
        isUp = true
        answered = false
    }

    public mutating func answer() {
        answered = inactive
        if !inactive { isUp = false }
    }

    public mutating func sceneChanged(inactive: Bool) {
        self.inactive = inactive
        guard !inactive, answered else { return }
        isUp = false
        answered = false
    }
}

extension DirectChat {
    /// One secret answer under this iPhone's approval rules. The value is taken once, inside `send`, after any passkey;
    /// it is never sent again. With "Always ask", or once the Mac says the window it was thought to have is closed, the
    /// answer asks for the passkey, and "Always ask" leaves no window behind however the answer ended.
    @MainActor
    public static func answerSecret(
        alwaysAsk: Bool,
        windowOpen: () async -> Bool,
        unlock: () async throws -> Void,
        validate: () throws -> Void,
        send: () async throws -> Void,
        forgetWindow: () -> Void,
        relock: () -> Void
    ) async throws {
        try validate()
        let open = await windowOpen()
        try validate()
        defer { if alwaysAsk { relock() } }
        if alwaysAsk || !open {
            do { try await unlock() } catch {
                try Task.checkCancellation()
                throw DirectSecretFailure.unlock
            }
        }
        try validate()
        do { try await send() } catch DirectSecretFailure.unlock {
            forgetWindow()
            throw DirectSecretFailure.unlock
        }
    }
}

extension LiveCompanionSource {
    public func directList() async throws -> [DirectChatSummary] {
        let reply: DirectList = try await client.call("chat.direct.list", params: [String: String]())
        return reply.chats
    }

    public func directRead(_ id: String, version: String?) async throws -> DirectRead {
        var params = ["threadId": id]
        params["version"] = version
        return try await client.call("chat.direct.read", params: params)
    }

    public func directDiff(_ id: String) async throws -> DirectDiff {
        try await client.call("chat.direct.diff", params: ["threadId": id])
    }

    public func directStart(card: Int, stamp: String, key: String) async throws -> String {
        let reply: DirectResult = try await client.call("chat.direct.start", params: DirectStart(card: card, stamp: stamp, idempotencyKey: key))
        return reply.threadId
    }

    public func secretChallenge(method: String, fields: [String: String], salt: String) async throws -> ApprovalChallengeResponse {
        let names = ["threadId", "turn", "secretCard", "secretName", "destination", "secretValue", "secretRef", "replace",
                     "githubRepo", "message", "sendAnyway", "session", "itemId", "field", "text"]
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        let values: [String?] = [salt, method] + names.map { fields[$0] }
        let digest = SHA256.hash(data: try encoder.encode(values)).map { String(format: "%02x", $0) }.joined()
        let challenge: ApprovalChallengeResponse = try await client.call("approval.challenge", params: ["verb": "policy", "action": "secret", "digest": digest])
        guard challenge.binding?.action == "secret", challenge.binding?.digest == digest else { throw DirectSecretFailure.changed }
        return challenge
    }

    public func directSend(_ id: String, message: String, key: String, asking: DirectChat.Asking?) async throws -> DirectChatStartedResponse {
        let sent: DirectSent = try await client.call("chat.direct.send", params: DirectSend(
            threadId: id, message: message, idempotencyKey: key, askSecrets: asking == nil ? nil : true, sendAnyway: asking?.sendAnyway, secretProof: asking?.secretProof))
        return DirectChatStartedResponse(ok: sent.pastedSecret == nil, threadId: sent.threadId, turnId: sent.turnId, error: sent.error,
                                         pastedSecret: sent.pastedSecret)
    }

    public func directSecret(_ id: String, fields: [String: String]) async throws {
        var params = fields
        params["threadId"] = id
        do {
            let answer: DirectChatStartedResponse = try await client.call("chat.direct.secret", params: params, timeout: .seconds(DirectSecretEntry.patience))
            guard answer.ok, answer.turnId != nil else { throw DirectSecretFailure(answer.error) }
        } catch let failure as DirectSecretFailure {
            throw failure
        } catch let error as CompanionRPCError where error.code == "passkey_step_up_required" {
            throw DirectSecretFailure.unlock
        } catch let error as CompanionRPCError where error.code == "rate_limited" {
            throw DirectSecretFailure.tooFast
        } catch {
            throw DirectSecretFailure.unavailable
        }
    }

    /// Without an item, the items. With one, its fields. Names only.
    public func directSecretChoices(_ id: String, turn: String, secretCard: String, item: String?, proof: String? = nil) async throws -> [DirectChatSecretChoice] {
        var params = ["threadId": id, "turn": turn, "secretCard": secretCard]
        params["secretRef"] = item
        params["secretProof"] = proof
        let reply: DirectChatSecretChoicesResponse
        do {
            reply = try await client.call("chat.direct.secret.choices", params: params, timeout: .seconds(DirectSecretEntry.patience))
        } catch let error as CompanionRPCError where error.code == "passkey_step_up_required" {
            throw DirectSecretFailure.unlock
        } catch let error as CompanionRPCError where error.code == "rate_limited" {
            throw DirectSecretFailure.tooFast
        } catch {
            throw DirectSecretFailure.noAnswer
        }
        guard reply.ok, let choices = reply.choices else { throw DirectSecretFailure(reply.error) }
        return choices
    }

    public func directStop(_ id: String) async throws {
        let _: DirectResult = try await client.call("chat.direct.stop", params: ["threadId": id])
    }

    public func directTerminalChallenge(_ id: String) async throws -> PhoneTerminalReview {
        let r: PhoneTerminalReview = try await client.call("chat.direct.terminal.challenge", params: ["threadId": id])
        let b = r.binding
        let s = r.scope
        guard b.verb == "terminal",
              b.action == "start-and-control",
              b.terminal == "direct:\(id)",
              s.action == "start-direct-chat",
              s.terminal == id,
              b.operation.isTerminalID,
              b.scopeDigest.utf8.count == 64,
              r.rpId == "toolroll.dev",
              !r.allowCredentials.isEmpty,
              r.userVerification == "required"
        else {
            throw TerminalFailure.controlChanged
        }
        return r
    }

    public func directTerminalCommit(review: PhoneTerminalReview, assertion: WebAuthnAssertion, wait: Bool = false) async throws -> DirectTerminalStartResult {
        let b = review.binding
        let params = DirectTerminalCommitParams(
            operation: b.operation,
            scopeDigest: b.scopeDigest,
            challenge: review.challenge,
            assertion: assertion,
            wait: wait ? true : nil
        )
        return try await client.call("chat.direct.terminal.commit", params: params)
    }

    public func directTerminalClose(_ id: String) async throws -> DirectTerminalCloseResult {
        try await client.call("chat.direct.terminal.close", params: ["threadId": id])
    }
}
