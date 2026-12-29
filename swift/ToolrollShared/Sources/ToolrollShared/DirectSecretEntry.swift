import Foundation
import Observation

public struct DirectSecretChoice: Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let result: String
    public let replacing: Bool
    public var needsValue: Bool { !id.hasPrefix("reuse") && id != "decline" && self != .onePassword && self != .naming }

    init(_ id: String, _ title: String, result: String? = nil, replacing: Bool = false) {
        self.id = id
        self.title = title
        self.result = result ?? title
        self.replacing = replacing
    }

    public static let decline = Self("decline", "Declined")
    /// The first answer to a card opened without a name.
    public static let naming = Self("name", "")
    /// Offered for an item picked in 1Password: it stays there and is read again at each use.
    public static let onePassword = Self("1password", "Keep in 1Password", result: vault)
    static let vault = "1Password"
}

public extension DirectChatSecretCard {
    private var savedStore: String {
        let saved = reuse ?? replaceAt
        if saved == "Project .env" { return "env" }
        if saved == DirectSecretChoice.vault { return "1password" }
        if saved?.hasPrefix("GitHub") == true { return "github" }
        return "local"
    }

    var choices: [DirectSecretChoice] {
        guard result == nil else { return [] }
        if askName == true { return [.naming] }
        if let reuse {
            let use = DirectSecretChoice(["env", "local"].contains(savedStore) ? "reuse-" + savedStore : "reuse", "Use saved · " + reuse, result: reuse)
            // Typing over an item in 1Password takes nothing away from it.
            if savedInOnePassword { return [use] + destinations }
            return [use, .init(savedStore, "Replace · " + reuse, result: reuse, replacing: true)]
        }
        return destinations
    }

    var savedInOnePassword: Bool { reuse == DirectSecretChoice.vault }

    fileprivate var destinations: [DirectSecretChoice] {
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
    case noTool = "1Password’s command-line tool isn’t on this computer."
    case signedOut = "1Password’s command-line tool isn’t signed in. In the 1Password app, open Settings → Developer and turn on “Integrate with 1Password CLI”."
    case locked = "1Password is locked or wasn’t approved in time. Approve it on this computer, then try again."
    case gone = "That item is no longer in 1Password. Choose another."
    case denied = "1Password didn’t give access to that item."
    case token = "1Password didn’t accept its service account token. Save a new one in Settings → Integrations."
    case noItems = "The 1Password service account can’t read any items. Add one to its vault, or create a service account that can read another vault."
    case tooMany = "1Password has too many items to list here. Enter the value instead."
    case waiting = "1Password is already waiting for an answer. Finish that first."
    case vaultFailed = "1Password couldn’t answer. Try again."
    case noFields = "That item has no field to use here. Choose another."
    case wrongField = "That field can’t be used here. It needs one line of up to 4,000 bytes."
    case notOwner = "Only the owner of this Toolroll can choose from its 1Password."
    case tooFast = "Too many requests. Wait a minute."
    case noAnswer = "Couldn’t reach 1Password. Check your connection and try again."

    public init(_ reason: String?) {
        if reason == "The answer was recorded. Check the latest reply." { self = .recorded }
        else { self = Self(rawValue: reason ?? "") ?? .unavailable }
    }

    public var words: String { Self.here(rawValue) }

    /// The Mac's words, as they read on this device. On the iPhone "this computer" is the Mac.
    public static func here(_ words: String) -> String {
        #if os(iOS)
        words.replacingOccurrences(of: "this computer", with: "your Mac")
            .replacingOccurrences(of: "In the 1Password app,", with: "In the 1Password app on your Mac,")
            .replacingOccurrences(of: "Settings → Integrations.", with: "Settings → Integrations on your Mac.")
        #else
        words
        #endif
    }
}

/// What the person is typing, for as long as it takes to send it once. The value lives only here, in memory.
@MainActor @Observable
public final class DirectSecretEntry {
    /// Seconds for an answer or a list. 1Password gives a person 45 to approve it.
    nonisolated public static let patience = 90.0

    public var value = ""
    /// What a card opened without a name is to be called. Someone may paste the value here by mistake, so it is kept no longer.
    public var name = ""
    public private(set) var selected: String?
    /// The choice on its way, while one is, and the card it answers.
    public private(set) var sending: String?
    public private(set) var asked: DirectChatSecretCard?
    /// The answer left the field: from here only the Mac knows what became of it.
    public private(set) var sent = false
    public private(set) var result: String?
    public private(set) var problem: DirectSecretFailure?
    public private(set) var revision = 0
    /// The Mac took the name. The next read brings the card with it.
    public private(set) var named = false
    /// 1Password's list, while it is open.
    public private(set) var list: OnePasswordList?
    /// What was picked there. It is sent in place of a typed value.
    public private(set) var picked: OnePasswordList.Picked?
    /// The answer waits for 1Password, which may be asking the person at the Mac.
    public private(set) var waiting = false
    /// The person ended that wait. What became of the answer still takes a fresh read.
    public private(set) var stopped = false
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
    /// Leaving also ends a wait for 1Password, and its prompt. `behind`: only another app is in front, maybe 1Password.
    public func leave(behind: Bool = false) {
        clear()
        if !behind {
            list?.close()
            picked = nil
            if waiting { stop() }
        }
        if !sent { submission?.cancel() }
    }

    /// The Mac shows a result for this card. One that ends in "…" is still being saved, and may leave the card open.
    public func answered(elsewhere result: String) {
        guard !busy else { return }
        list?.close()
        if !result.hasSuffix("…") { leave() }
    }

    public func stop() {
        guard waiting else { return }
        stopped = true
        submission?.cancel()
    }

    public func browse(_ load: @escaping OnePasswordList.Load) {
        guard !busy, !unconfirmed, list == nil else { return }
        problem = nil
        list = OnePasswordList(load: load) { [weak self] picked, failure in
            guard let self else { return }
            list = nil
            problem = failure
            guard let picked else { return }
            clear()
            selected = nil
            self.picked = picked
        }
    }

    /// Back to typing the value.
    public func unpick(_ card: DirectChatSecretCard) {
        guard !busy else { return }
        picked = nil
        problem = nil
        selected = card.choices.first { $0.replacing && card.reuse != nil && !card.savedInOnePassword }?.id
    }

    public func choices(for card: DirectChatSecretCard) -> [DirectSecretChoice] {
        picked == nil || card.result != nil ? card.choices : [.onePassword] + card.destinations
    }

    public func choice(for card: DirectChatSecretCard) -> DirectSecretChoice? {
        guard picked != nil else { return card.choice(selected) }
        let options = choices(for: card)
        return options.first { $0.id == selected } ?? options.first
    }

    /// A fresh read, taken after the last answer, shows this request still waiting.
    public func reopen() {
        named = false
        if unconfirmed || problem == .changed { problem = stopped ? nil : .open }
        stopped = false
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
        guard !busy, !unconfirmed, result == nil, card.result == nil, choice == .decline || choices(for: card).contains(choice),
              !choice.needsValue || picked != nil || !value.isEmpty, choice != .naming || !name.isEmpty else { return }
        if !choice.needsValue && choice != .naming { clear() }
        let typed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let ref = choice.needsValue || choice == .onePassword ? picked?.id : nil
        sending = choice.id
        asked = card
        problem = nil
        stopped = false
        let ticket = revision
        let draft = value
        defer {
            sending = nil
            asked = nil
            sent = false
            waiting = false
        }
        do {
            try await send {
                try Task.checkCancellation()
                guard self.revision == ticket, !self.sent else { throw CancellationError() }
                self.sent = true
                self.waiting = ref != nil || (choice.id == "reuse" && card.savedInOnePassword)
                defer { self.clear() }
                if choice == .naming { return ["turn": turn, "secretCard": card.id, "secretName": typed] }
                var fields = ["turn": turn, "secretCard": card.id, "destination": choice.id]
                if let ref { fields["secretRef"] = ref } else if choice.needsValue { fields["secretValue"] = self.value }
                if choice.replacing { fields["replace"] = "yes" }
                if choice.id == "github" { fields["githubRepo"] = card.github }
                return fields
            }
            guard sent else { throw DirectSecretFailure.unavailable }
            if choice == .naming { named = true } else { result = choice.result }
            picked = nil
        } catch is CancellationError where !sent {
            clear()
        } catch {
            let failure = error as? DirectSecretFailure ?? .unavailable
            // Dismissing the passkey sheet sends nothing, so what was typed is still there to save.
            if failure == .unlock, sent, revision == ticket &+ 1 {
                value = draft
                name = typed
            } else if failure == .name, revision == ticket &+ 1 { name = typed }
            else if failure != .unlock { clear() }
            problem = failure
        }
    }
}

/// Mirror, `dump` and a debugger's description show the type and nothing it holds.
extension DirectSecretEntry: CustomReflectable {
    nonisolated public var customMirror: Mirror { Mirror(self, children: []) }
}
