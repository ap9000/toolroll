import Foundation
import Testing
@testable import ToolrollShared

// Made while the test runs, so no key shape is ever committed.
private func letters(_ count: Int) -> String {
    "a1B2" + (0..<count).map { _ in String("ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789".randomElement()!) }.joined()
}
private func stripe() -> String { ["sk_", "live_", letters(24)].joined() }

/// The Mac's answer: where the key is in the message as it was sent, in UTF-16 units.
private func pasted(_ key: String, in sent: String, name: String? = "STRIPE_KEY") throws -> PastedSecret {
    let spot = (sent as NSString).range(of: key, options: .literal)
    let reply = DirectChatStartedResponse(ok: false, error: "This looks like a key.",
        pastedSecret: DirectChatPastedSecret(start: spot.location, length: spot.length, name: name, sendAnyway: String(repeating: "a", count: 64)))
    return try #require(PastedSecret(reply))
}

@Test("Only a name is read after /secret, as the Mac reads it")
func secretCommandWords() {
    let value = letters(20), upper = ["AK", "IA", "Q3EGRZ7TWYDL2MNB"].joined()
    let rows: [(String, String?, Bool)] = [
        ("/secret", nil, false), ("  /SECRET  ", nil, false), ("/secret STRIPE_KEY", "STRIPE_KEY", false),
        ("/secret STRIPE_KEY " + value, "STRIPE_KEY", true), ("/secret STRIPE_KEY=" + value, "STRIPE_KEY", true),
        ("/secret STRIPE_KEY\n" + value, "STRIPE_KEY", true), ("/secret " + value, nil, true), ("/secret: " + value, nil, true),
        ("/secret=" + value, nil, true), ("/secret " + upper, nil, true), ("/secret JBSWY3DPEHPK3PXPJBSWY3DP", nil, true),
        ("/secret stripe_key", nil, true), ("/secret STRIPE_KEY\r\n" + value, "STRIPE_KEY", true),
    ]
    for (text, name, extra) in rows {
        let read = SecretText.command(text)
        #expect(read?.name == name && read?.extra == extra && read?.long == false, "\(text.prefix(20))")
        #expect(read?.text.contains(value) == false)
        #expect(SecretText.mayHoldKey(text) == extra)
    }
    for text in ["/secrets", "/secret-manager x", "/src/secret", "say /secret STRIPE_KEY", "/model x"] { #expect(SecretText.command(text) == nil) }
    let long = String(repeating: "A_", count: 25)
    #expect(SecretText.command("/secret " + long) == .init(name: nil, extra: true, long: true))
    #expect(SecretText.command("/secret " + String(repeating: "A", count: 40))?.name?.count == 40)
    #expect(SecretText.mayHoldKey("Use " + stripe()) && !SecretText.mayHoldKey("Use STRIPE_KEY to list customers"))
}

@MainActor @Test("Exactly the key comes out of the message, whatever stands around it")
func pastedKeyComesOut() throws {
    let around: [(String, String)] = [
        ("", ""), ("", "\nThen stop."), ("First line\nUse ", ""), ("Hi \u{1F44B}\u{1F3FD}\n\nUse ", " to list customers.\n\nThen stop.\n"),
        ("\n\n   Use\n\t", "\n\n\n"), ("e\u{301}\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467} ", "\u{1F3FD}!"),
    ]
    for (before, after) in around {
        for ending in ["\n", "\r\n", "\r"] {
            let key = stripe(), written = (before + key + after).replacingOccurrences(of: "\n", with: ending)
            let draft = SecretText.plainLines(written)
            #expect(!draft.utf16.contains(13))
            // As it stands, and trimmed with a file named after it.
            for sent in [draft, draft.trimmingCharacters(in: .whitespacesAndNewlines) + "\n\nAttached images in this workspace:\n- a.png"] {
                let secrets = ChatSecrets()
                secrets.ask(try pasted(key, in: sent), draft: draft, sent: sent, request: "r")
                let cut = try #require(secrets.cut())
                #expect(cut.value == key && cut.name == "STRIPE_KEY")
                #expect(Array(cut.rest.utf16) == Array(((before + after).allSatisfy(\.isWhitespace) ? "" : before + "STRIPE_KEY" + after).utf16))
                let mark = try #require(secrets.question?.mark)
                #expect((draft as NSString).substring(with: mark) == key)
                var shown = ""
                dump(secrets, to: &shown)
                dump(secrets.question, to: &shown)
                dump(cut, to: &shown)
                #expect(!shown.contains(key) && !String(describing: secrets.question as Any).contains(key))
            }
        }
    }
    // A key in a file's name is in no place the box could cut.
    let key = stripe(), secrets = ChatSecrets(), sent = "Read this\n\n- " + key + ".png"
    secrets.ask(try pasted(key, in: sent), draft: "Read this", sent: sent, request: "r")
    #expect(secrets.question?.mark == nil && secrets.cut() == nil)
    // Any edit ends the question.
    secrets.edited("Read this now")
    #expect(secrets.question == nil)
}

@MainActor @Test("The key goes from the box to its card, and the box keeps the rest once the card is there")
func pastedKeyReachesItsCard() throws {
    let key = stripe(), other = stripe(), draft = "Use STRIPE_KEY=" + key + " and " + other
    let secrets = ChatSecrets()
    secrets.ask(try pasted(key, in: draft), draft: draft, sent: draft, request: "r")
    let cut = try #require(secrets.cut())
    // A name already written beside the key isn't written twice.
    #expect(cut.rest == "Use STRIPE_KEY and " + other)
    secrets.opened(turn: "one", from: draft, cut: cut)
    #expect(secrets.expected == "one" && secrets.entry(for: "one")?.value == key && secrets.entry(for: "two") == nil)
    // Left before the card came: the key is gone from it, and asking again puts it back rather than opening another.
    secrets.leave()
    #expect(secrets.entry(for: "one")?.value == "" && secrets.question != nil)
    #expect(secrets.awaits(draft) && secrets.entry(for: "one")?.value == key)
    #expect(secrets.shown(draft: draft) == cut.rest && secrets.question == nil && secrets.expected == nil && !secrets.awaits(draft))
    // The second key of the same kind gets a name of its own, of a length a card takes.
    secrets.edited(cut.rest)
    secrets.ask(try pasted(other, in: cut.rest), draft: cut.rest, sent: cut.rest, request: "s")
    #expect(secrets.cut()?.name == "STRIPE_KEY_2")
    let long = String(repeating: "A", count: 39) + "B"
    for (turn, expected) in [("three", long), ("four", String(repeating: "A", count: 38) + "_2")] {
        secrets.ask(try pasted(other, in: cut.rest, name: long), draft: cut.rest, sent: cut.rest, request: "s")
        let next = try #require(secrets.cut())
        #expect(next.name == expected)
        secrets.opened(turn: turn, from: cut.rest, cut: next)
        _ = secrets.shown(draft: cut.rest)
    }
    // Words changed meanwhile are the person's own.
    secrets.opened(turn: "five", from: "/secret")
    #expect(secrets.shown(draft: "/secret and more") == nil)
    secrets.ask(try pasted(key, in: draft, name: nil), draft: draft, sent: draft, request: "r")
    #expect(secrets.cut()?.rest == "Use STRIPE_KEY= and " + other)
}

@MainActor @Test("A card opened without a name takes one first, and never keeps what was pasted there")
func secretCardIsNamedFirst() async throws {
    let card = DirectChatSecretCard(id: UUID().uuidString, name: "", label: "Secret", chat: "Shop", href: "", askName: true)
    #expect(card.choices == [.naming] && card.choice(nil) == .naming)
    let entry = DirectSecretEntry()
    await entry.submit(.naming, card: card, turn: "t") { _ in Issue.record("Sent without a name") }
    entry.name = " PAYMENTS_KEY "
    await entry.submit(.naming, card: card, turn: "t") { take in
        #expect(try take() == ["turn": "t", "secretCard": card.id, "secretName": "PAYMENTS_KEY"])
        throw DirectSecretFailure.name
    }
    #expect(entry.name == "PAYMENTS_KEY" && entry.problem == .name && !entry.named)
    await entry.submit(.naming, card: card, turn: "t") { take in _ = try take() }
    #expect(entry.named && entry.result == nil && entry.name.isEmpty)
    entry.reopen()
    #expect(!entry.named)
    let pasted = stripe()
    entry.name = pasted
    var shown = ""
    dump(entry, to: &shown)
    #expect(!shown.contains(pasted))
    entry.leave()
    #expect(entry.name.isEmpty)
    #expect(DirectSecretFailure("Use a name like STRIPE_KEY: up to 40 capital letters, numbers and underscores. Some names are taken by the agent.") == .name)
}

@Test("What is left of a key after an edit is still known, and other words are not")
func partsOfAKey() {
    let key = stripe(), body = letters(60), word = ["hunt", "er2"].joined()
    var held = HeldKeys()
    held.note("Check the totals")
    #expect(held.isEmpty)
    let left: [(String, [String])] = [
        ("Use STRIPE_KEY=\(key) to list customers on port 4561", [String(key.prefix(14)), String(key.suffix(8)), "x" + key.dropFirst(5).prefix(12) + "y"]),
        (["-----BEGIN ", "PRIVATE KEY-----\n"].joined() + body, [String(body.suffix(20)), String(body.prefix(9))]),
        ("/secret STRIPE_KEY " + word, [word, "Use " + word]),
        ("https://shop:pa)\(word)pass@db.internal/x", [word + "pass"]),
    ]
    for (text, parts) in left {
        held = HeldKeys()
        held.note(text)
        #expect(held.mark(text))
        for part in parts { #expect(held.mark(part), "\(text.prefix(12)) \(part.count)") }
        #expect(!held.mark("Check the footer on port 4561, then read https://toolroll.dev") && !held.mark("Use STRIPE_KEY to list customers"))
        #expect(!String(reflecting: held).contains(key.prefix(8)) && !"\(held)".contains(word))
    }
}
