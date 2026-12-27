import Foundation
import Testing
@testable import ToolrollShared

private typealias Choice = DirectChatSecretChoice

private func card(reuse: String? = nil, replaceAt: String? = nil) -> DirectChatSecretCard {
    DirectChatSecretCard(id: UUID().uuidString, name: "PAYMENTS_KEY", label: "Payments key", chat: "Shop", href: "", localSaved: reuse == "macOS Keychain",
                         replaceAt: replaceAt, local: "macOS Keychain", github: "shop/payments", replace: false, reuse: reuse,
                         onePassword: "Approve in 1Password on this computer")
}

private let provider = Choice(id: "v/payments", name: "Payments provider", vault: "Shop"), key = Choice(id: "v/payments/key", name: "API key", vault: nil)

@MainActor private func settled(_ list: OnePasswordList?) async throws {
    let end = ContinuousClock.now + .seconds(10)
    while list?.busy == true {
        try #require(ContinuousClock.now < end)
        await Task.yield()
    }
}

@MainActor private func chosen() async throws -> DirectSecretEntry {
    let entry = DirectSecretEntry()
    entry.value = "typed"
    entry.browse { $0 == nil ? [provider] : [key] }
    try await settled(entry.list)
    entry.list?.choose(provider)
    try await settled(entry.list)
    return entry
}

@MainActor @Test("An item with one field is chosen at once, and only the choice is sent")
func onePasswordChosen() async throws {
    let entry = try await chosen(), card = card(reuse: "macOS Keychain")
    #expect(entry.list == nil && entry.value.isEmpty)
    #expect(entry.picked == OnePasswordList.Picked(id: "v/payments/key", name: "Payments provider · API key"))
    #expect(entry.choices(for: card).map(\.id) == ["1password", "run", "env", "local", "github"])
    let keep = try #require(entry.choice(for: card))
    #expect(keep.id == "1password" && !keep.needsValue)
    await entry.submit(keep, card: card, turn: "t") { take in
        let fields = try take()
        #expect(fields == ["turn": "t", "secretCard": card.id, "destination": "1password", "secretRef": "v/payments/key"])
        #expect(entry.waiting)
        throw DirectSecretFailure("1Password is locked or wasn’t approved in time. Approve it on this computer, then try again.")
    }
    #expect(entry.problem == .locked && entry.picked != nil && !entry.waiting, "A refusal keeps the choice for another try")
    let local = try #require(entry.choices(for: card).first { $0.id == "local" })
    await entry.submit(local, card: card, turn: "t") { take in
        let fields = try take()
        #expect(fields == ["turn": "t", "secretCard": card.id, "destination": "local", "secretRef": "v/payments/key", "replace": "yes"])
    }
    #expect(entry.result == "macOS Keychain" && entry.picked == nil)
    var shown = ""
    dump(entry, to: &shown)
    #expect(!shown.contains("Payments"))
}

@MainActor @Test("An item with several fields asks which, and searching finds names and vaults")
func onePasswordFields() async throws {
    let entry = DirectSecretEntry(), other = Choice(id: "v/archive", name: "Archive", vault: "Old"), second = Choice(id: "v/payments/old", name: "Old key", vault: nil)
    entry.browse { $0 == nil ? [provider, other] : [key, second] }
    let list = try #require(entry.list)
    #expect(list.busy)
    try await settled(list)
    for (search, found) in [("", [provider, other]), ("pay", [provider]), ("shop PAY", [provider]), ("old", [other]), ("nothing", [])] {
        list.search = search
        #expect(list.matching == found)
    }
    list.choose(provider)
    try await settled(list)
    #expect(list.item == provider && list.matching == [key, second] && entry.picked == nil)
    list.back()
    #expect(list.item == nil && list.matching.isEmpty && list.search == "nothing")
    list.choose(provider)
    try await settled(list)
    list.choose(second)
    #expect(entry.picked?.name == "Payments provider · Old key" && entry.list == nil)
    entry.unpick(card(reuse: "macOS Keychain"))
    #expect(entry.picked == nil && entry.choice(for: card(reuse: "macOS Keychain"))?.replacing == true, "Back at the field")
}

@MainActor @Test("A list that can't open says why on the card, and an item that can't keeps the list")
func onePasswordRefused() async throws {
    let entry = DirectSecretEntry(), words = "1Password’s command-line tool isn’t signed in. In the 1Password app, open Settings → Developer and turn on “Integrate with 1Password CLI”."
    entry.browse { _ in throw DirectSecretFailure(words) }
    try await settled(entry.list)
    #expect(entry.list == nil && entry.problem == .signedOut)
    entry.browse { _ in throw URLError(.timedOut) }
    try await settled(entry.list)
    #expect(entry.list == nil && entry.problem == .noAnswer && !entry.unconfirmed, "Nothing was sent, so there is nothing to check")
    entry.browse { if $0 == nil { return [provider] } else { throw DirectSecretFailure("That item is no longer in 1Password. Choose another.") } }
    #expect(entry.problem == nil)
    let list = try #require(entry.list)
    try await settled(list)
    list.choose(provider)
    try await settled(list)
    #expect(entry.list === list && list.problem == .gone && list.matching == [provider])
}

@MainActor @Test("Cancel and leaving end the wait. Another app in front, 1Password itself, doesn't")
func onePasswordWaits() async throws {
    for away in ["cancel", "leave", "behind"] {
        let entry = DirectSecretEntry(), (reached, arrive) = AsyncStream<Void>.makeStream()
        var ended = false
        entry.browse { _ in
            arrive.yield()
            do { try await Task.sleep(for: .seconds(60)) } catch { ended = true; throw error }
            return [provider]
        }
        for await _ in reached { break }
        switch away {
        case "cancel": entry.list?.close()
        case "leave": entry.leave()
        default: entry.leave(behind: true)
        }
        for _ in 0..<50 { await Task.yield() }
        #expect(ended == (away != "behind") && (entry.list == nil) == ended && entry.problem == nil)
        entry.leave()
    }
    for away in ["cancel", "leave", "behind"] {
        let entry = try await chosen(), card = card(), keep = try #require(entry.choice(for: card)), (reached, arrive) = AsyncStream<Void>.makeStream()
        let sending = entry.start(keep, card: card, turn: "t") { take in
            _ = try take()
            arrive.yield()
            try await Task.sleep(for: .seconds(away == "behind" ? 0 : 60))
        }
        for await _ in reached { break }
        switch away {
        case "cancel": entry.stop()
        case "leave": entry.leave()
        default: entry.leave(behind: true)
        }
        await sending?.value
        #expect(entry.result == (away == "behind" ? "1Password" : nil))
        guard away != "behind" else { continue }
        #expect(entry.unconfirmed && entry.stopped, "1Password may have answered just before")
        #expect((entry.picked != nil) == (away == "cancel"))
        entry.reopen()
        #expect(entry.problem == nil && !entry.stopped && !entry.unconfirmed)
    }
}

@MainActor @Test("A card answered elsewhere closes its list, and an answer of its own goes on")
func onePasswordAnsweredElsewhere() async throws {
    let entry = DirectSecretEntry()
    entry.browse { _ in try await Task.sleep(for: .seconds(60)); return [provider] }
    entry.answered(elsewhere: "Saving…")
    #expect(entry.list == nil)
    let own = try await chosen(), card = card(), keep = try #require(own.choice(for: card)), (reached, arrive) = AsyncStream<Void>.makeStream(), (held, letGo) = AsyncStream<Void>.makeStream()
    let sending = own.start(keep, card: card, turn: "t") { take in
        _ = try take()
        arrive.yield()
        for await _ in held { break }
    }
    for await _ in reached { break }
    own.answered(elsewhere: "1Password")
    letGo.yield()
    await sending?.value
    #expect(own.result == "1Password")
    let other = try await chosen()
    other.answered(elsewhere: "Waiting for 1Password…")
    #expect(other.picked != nil, "It may still come back open")
    other.answered(elsewhere: "This run only")
    #expect(other.picked == nil)
}

@MainActor @Test("An item saved before is used or changed, never replaced by typing alone")
func onePasswordSaved() async throws {
    let saved = card(reuse: "1Password"), entry = DirectSecretEntry(), use = try #require(entry.choice(for: saved))
    #expect(entry.choices(for: saved).map(\.id) == ["reuse", "run", "env", "local", "github"])
    #expect(use.title == "Use saved · 1Password" && !entry.choices(for: saved).contains { $0.replacing })
    await entry.submit(use, card: saved, turn: "t") { take in
        let fields = try take()
        #expect(fields == ["turn": "t", "secretCard": saved.id, "destination": "reuse"])
        #expect(entry.waiting)
    }
    #expect(entry.result == "1Password")
    #expect(DirectSecretEntry().choice(for: card(replaceAt: "1Password"))?.id == "local")
}

@Test("Every sentence the Mac has for 1Password is one the apps can show")
func onePasswordSentences() throws {
    var root = URL(fileURLWithPath: #filePath)
    while !FileManager.default.fileExists(atPath: root.appendingPathComponent("src/agent-thread").path) { root.deleteLastPathComponent() }
    var sentences = Set<String>()
    for name in ["onepassword", "secret-answer"] {
        let source = try String(contentsOf: root.appendingPathComponent("src/agent-thread/\(name).ts"), encoding: .utf8)
        for match in source.matches(of: /"([^"\n]*(?:1Password|item|field)[^"\n]*\.)"/) { sentences.insert(String(match.1)) }
    }
    #expect(sentences.count >= 12)
    for one in sentences { #expect(DirectSecretFailure(one).rawValue == one) }
}
