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

@Test("Leaving before the card shows drops the card, not the key in the message")
@MainActor func leavingBeforeTheCard() throws {
    let key = stripe(), draft = "Use " + key, secrets = ChatSecrets()
    secrets.ask(try pasted(key, in: draft), draft: draft, sent: draft, request: "r")
    let cut = try #require(secrets.cut())
    secrets.opened(turn: "t", from: draft, cut: cut)
    let entry = secrets.entry(for: "t")
    secrets.leave()
    #expect(entry?.value == "")
    #expect(secrets.shown(draft: draft) == nil, "The message keeps its key")
    #expect(secrets.expected == nil && !secrets.awaits(draft) && secrets.entry(for: "t") == nil)
    #expect(secrets.question(for: draft) != nil, "The safe choice is still there")

    secrets.opened(turn: "u", from: draft, cut: cut)
    #expect(secrets.shown(draft: draft) == "Use STRIPE_KEY")
    secrets.leave()
    #expect(secrets.entry(for: "u")?.value == "" && secrets.shown(draft: "Use STRIPE_KEY") == nil)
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
        ("\n\n   Use\n\t", "\n\n\n"), ("\u{200B}", ""), ("\u{200B} Use ", " to list customers."), ("e\u{301}\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467} ", "\u{1F3FD}!"),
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
    // Asked again before the card came, it looks for the same one rather than opening another.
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
    entry.name = "PAYMENTS_KEY"
    await entry.submit(.naming, card: card, turn: "t") { take in
        _ = try take()
        throw DirectSecretFailure.unlock
    }
    #expect(entry.name == "PAYMENTS_KEY")
    await entry.submit(.naming, card: card, turn: "t") { take in
        _ = try take()
        entry.leave()
        throw DirectSecretFailure.unlock
    }
    #expect(entry.name.isEmpty)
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

@Test("The check that runs on every keystroke finds what a check of the text and each of its lines finds")
func quickCheckFindsTheSame() {
    func slow(_ text: String) -> Bool {
        let lines = text.split(omittingEmptySubsequences: true, whereSeparator: \.isNewline).map(String.init)
        return ([text] + lines).contains { one in
            let ascii = CompanionSecretRedactor.jsASCII(one)
            return CompanionSecretRedactor.patterns.contains { $0.firstMatch(in: ascii, range: NSRange(location: 0, length: ascii.utf16.count)) != nil }
        }
    }
    let pieces = [stripe(), "sk_live_", "a1B2", "https", "://", "x+y", "shop", ":", "hunter2", "@", "db", "/", ".", " ", "\n", "\r\n", "\t", "\u{A0}", "\u{2028}",
                  "\u{85}", "é", "\u{1F44B}", "\u{FEFF}", "_authToken", "=", "\"", "AKIA", "Q3EGRZ7TWYDL2MNB", "SecretAccessKey", letters(36), "-----BEGIN ",
                  "PRIVATE KEY-----", "PuTTY-User-Key-File-", "2", "eyJ", "Check the totals"]
    var found = 0
    for _ in 0..<6000 {
        let text = (0..<Int.random(in: 1...14)).map { _ in pieces.randomElement()! }.joined()
        let expected = slow(text)
        if expected { found += 1 }
        #expect(CompanionSecretRedactor.containsSecret(text) == expected, "\(text.debugDescription)")
    }
    #expect(found > 500 && found < 5500)
    for unit in UInt16.min...UInt16.max where !(0xD800...0xDFFF).contains(unit) {
        let made = CompanionSecretRedactor.jsASCII(String(utf16CodeUnits: [unit], count: 1)).utf8.first
        #expect(made == (CompanionSecretRedactor.jsWhitespace.contains(unit) ? 0x20 : unit < 0x80 ? UInt8(unit) : 1))
    }
}
