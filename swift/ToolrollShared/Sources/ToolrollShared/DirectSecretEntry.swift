import Foundation
import Observation

public struct DirectSecretChoice: Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let result: String
    public let replacing: Bool
    public var needsValue: Bool { !id.hasPrefix("reuse") && id != "decline" && self != .naming }

    init(_ id: String, _ title: String, result: String? = nil, replacing: Bool = false) {
        self.id = id
        self.title = title
        self.result = result ?? title
        self.replacing = replacing
    }

    public static let decline = Self("decline", "Declined")
    /// The first answer to a card opened without a name.
    public static let naming = Self("name", "")
}

public extension DirectChatSecretCard {
    private var savedStore: String {
        let saved = reuse ?? replaceAt
        if saved == "Project .env" { return "env" }
        if saved?.hasPrefix("GitHub") == true { return "github" }
        return "local"
    }

    var choices: [DirectSecretChoice] {
        guard result == nil else { return [] }
        if askName == true { return [.naming] }
        if let reuse {
            let use = savedStore == "github" ? "reuse" : "reuse-" + savedStore
            return [.init(use, "Use saved · " + reuse, result: reuse),
                    .init(savedStore, "Replace · " + reuse, result: reuse, replacing: true)]
        }
        var options = [DirectSecretChoice("run", "This run only")]
        if let replace { options.append(.init("env", "Project .env", replacing: replace)) }
        if let local { options.append(.init("local", local, replacing: localSaved == true)) }
        if let github {
            options.append(.init("github", "GitHub repo secret", result: "GitHub repo secret · " + github, replacing: savedStore == "github"))
        }
        return options
    }

    func choice(_ selected: String?) -> DirectSecretChoice? {
        let options = choices
        if let match = options.first(where: { $0.id == selected }) { return match }
        if reuse != nil { return options.first }
        if replaceAt != nil, let saved = options.first(where: { $0.id == savedStore }) { return saved }
        return options.first(where: { $0.id == "local" }) ?? options.first
    }
}

public enum DirectSecretFailure: String, Error {
    case changed = "This request is no longer open. Check the latest reply."
    case unlock = "Unlock approvals to continue, or answer on your Mac."
    case invalid = "Enter one line of up to 4,000 bytes without control characters."
    case recorded = "The answer was recorded, but the chat couldn’t continue. Send a follow-up."
    case unavailable = "Couldn’t confirm the answer."
    case open = "This request is still open. You can answer again."
    case access = "Your project access changed. Sign in again."
    case missing = "The saved secret is unavailable. Check this computer’s secret store."
    case saved = "This secret is already saved. Refresh the chat."
    case replaced = "The saved secret changed. Refresh the chat before saving."
    case repository = "The GitHub repository changed. Refresh the chat."
    case github = "GitHub didn’t confirm the save. Check the repository and your GitHub sign-in."
    case unsafeFile = "Check that .env is a regular, unlinked file and Git ignores it. Then refresh the chat."
    case changedFile = "The entry in .env changed. Refresh the chat before saving."
    case quoting = "This value can’t be quoted safely in .env. Choose another destination."
    case destination = "Choose an available destination."
    case name = "Use a name like STRIPE_KEY: up to 40 capital letters, numbers and underscores. Some names are taken by the agent."
    case stopped = "The chat couldn’t start. Check the latest reply and try again."

    public init(_ reason: String?) {
        if reason == "The answer was recorded. Check the latest reply." { self = .recorded }
        else { self = Self(rawValue: reason ?? "") ?? .unavailable }
    }
}

/// What the person is typing, for as long as it takes to send it once. The value lives only here, in memory.
@MainActor @Observable
public final class DirectSecretEntry {
    public var value = ""
    /// What a card opened without a name is to be called. Someone may paste the value here by mistake, so it is kept no longer.
    public var name = ""
    public private(set) var selected: String?
    /// The choice on its way, while one is.
    public private(set) var sending: String?
    /// The answer left the field: from here only the Mac knows what became of it.
    public private(set) var sent = false
    public private(set) var result: String?
    public private(set) var problem: DirectSecretFailure?
    public private(set) var revision = 0
    /// The Mac took the name. The next read brings the card with it.
    public private(set) var named = false
    @ObservationIgnored private var submission: Task<Void, Never>?

    public init() {}

    public var busy: Bool { sending != nil }
    /// An answer may have arrived. Nothing can be sent until a fresh read shows whether the request is still open.
    public var unconfirmed: Bool { problem == .unavailable && result == nil }

    public func clear() {
        value = ""
        name = ""
        revision &+= 1
    }

    /// The person left, or the connection changed: wipes the field and stops an answer still in it. One that went out is
    /// never cut off. The Mac may already be saving it, and a Keychain prompt there puts another app in front.
    public func leave() {
        clear()
        if !sent { submission?.cancel() }
    }

    /// A fresh read, taken after the last answer, shows this request still waiting.
    public func reopen() {
        named = false
        if unconfirmed || problem == .changed { problem = .open }
    }

    public func select(_ destination: String) {
        guard !busy else { return }
        if destination.hasPrefix("reuse") { clear() }
        problem = nil
        selected = destination
    }

    @discardableResult
    public func start(_ choice: DirectSecretChoice, card: DirectChatSecretCard, turn: String,
                      send: @escaping @MainActor (@MainActor () throws -> [String: String]) async throws -> Void) -> Task<Void, Never>? {
        guard submission == nil else { return nil }
        let task = Task {
            await submit(choice, card: card, turn: turn, send: send)
            submission = nil
        }
        submission = task
        return task
    }

    public func submit(_ choice: DirectSecretChoice, card: DirectChatSecretCard, turn: String,
                       send: @MainActor (@MainActor () throws -> [String: String]) async throws -> Void) async {
        guard !busy, !unconfirmed, result == nil, card.result == nil, choice == .decline || card.choices.contains(choice),
              !choice.needsValue || !value.isEmpty, choice != .naming || !name.isEmpty else { return }
        if !choice.needsValue && choice != .naming { clear() }
        let typed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        sending = choice.id
        problem = nil
        let ticket = revision
        defer {
            sending = nil
            sent = false
        }
        do {
            try await send {
                try Task.checkCancellation()
                guard self.revision == ticket, !self.sent else { throw CancellationError() }
                self.sent = true
                defer { self.clear() }
                if choice == .naming { return ["turn": turn, "secretCard": card.id, "secretName": typed] }
                var fields = ["turn": turn, "secretCard": card.id, "destination": choice.id]
                if choice.needsValue { fields["secretValue"] = self.value }
                if choice.replacing { fields["replace"] = "yes" }
                if choice.id == "github" { fields["githubRepo"] = card.github }
                return fields
            }
            guard sent else { throw DirectSecretFailure.unavailable }
            if choice == .naming { named = true } else { result = choice.result }
        } catch is CancellationError where !sent {
            clear()
        } catch {
            let failure = error as? DirectSecretFailure ?? .unavailable
            // Dismissing the passkey sheet sends nothing, so what was typed is still there to save.
            if failure == .name, revision == ticket &+ 1 { name = typed }
            else if failure != .unlock { clear() }
            problem = failure
        }
    }
}

/// Mirror, `dump` and a debugger's description show the type and nothing it holds.
extension DirectSecretEntry: CustomReflectable {
    nonisolated public var customMirror: Mirror { Mirror(self, children: []) }
}
