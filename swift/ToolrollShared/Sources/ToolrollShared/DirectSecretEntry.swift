import Foundation
import Observation

public struct DirectSecretChoice: Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let result: String
    public let replacing: Bool
    public var needsValue: Bool { !id.hasPrefix("reuse") && id != "decline" }

    init(_ id: String, _ title: String, result: String? = nil, replacing: Bool = false) {
        self.id = id
        self.title = title
        self.result = result ?? title
        self.replacing = replacing
    }

    public static let decline = Self("decline", "Declined")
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
    case unavailable = "Couldn’t confirm the answer. Refresh this chat before trying again."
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
    case stopped = "The chat couldn’t start. Check the latest reply and try again."

    public init(_ reason: String?) {
        if reason == "The answer was recorded. Check the latest reply." { self = .recorded }
        else { self = Self(rawValue: reason ?? "") ?? .unavailable }
    }
}

@MainActor @Observable
public final class DirectSecretEntry {
    public var value = ""
    public private(set) var selected: String?
    public private(set) var busy = false
    public private(set) var result: String?
    public private(set) var problem: DirectSecretFailure?
    public private(set) var revision = 0

    public init() {}

    public func clear() {
        value = ""
        revision &+= 1
    }

    public func select(_ destination: String) {
        guard !busy else { return }
        if destination.hasPrefix("reuse") { clear() }
        problem = nil
        selected = destination
    }

    public func submit(_ choice: DirectSecretChoice, card: DirectChatSecretCard, turn: String,
                       send: @MainActor (@MainActor () throws -> [String: String]) async throws -> Void) async {
        guard !busy, result == nil, card.result == nil, choice == .decline || card.choices.contains(choice),
              !choice.needsValue || !value.isEmpty else { return }
        if !choice.needsValue { clear() }
        busy = true
        problem = nil
        let ticket = revision
        defer { clear(); busy = false }
        var consumed = false
        do {
            try await send {
                try Task.checkCancellation()
                guard self.revision == ticket else { throw CancellationError() }
                consumed = true
                defer { self.clear() }
                var fields = ["turn": turn, "secretCard": card.id, "destination": choice.id]
                if choice.needsValue { fields["secretValue"] = self.value }
                if choice.replacing { fields["replace"] = "yes" }
                if choice.id == "github" { fields["githubRepo"] = card.github }
                return fields
            }
            guard consumed else { throw DirectSecretFailure.unavailable }
            result = choice.result
        } catch is CancellationError {
            return
        } catch {
            problem = error as? DirectSecretFailure ?? .unavailable
        }
    }
}
