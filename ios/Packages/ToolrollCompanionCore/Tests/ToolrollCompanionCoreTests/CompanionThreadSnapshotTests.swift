import Foundation
import Testing
@testable import ToolrollCompanionCore

@Test("CompanionThreadSnapshot persists bounded thread lists and message tails and isolates pairings")
func threadSnapshotRoundTripAndIsolation() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(
        directory: dir,
        tombstones: CompanionPairingTombstones(),
        writeGate: CompanionThreadSnapshotWriteGate()
    )

    let now = Date(timeIntervalSince1970: 1_800_000_000)
    var snapshot = CompanionThreadSnapshot(machineId: "mac-a", deviceId: "dev-1")

    let summaries = (1...55).map { i in
        DirectChatSummary(
            id: "d-\(i)",
            agent: i % 2 == 0 ? "Codex" : "Claude",
            title: "Thread \(i)",
            project: "toolroll",
            changed: i % 4,
            readOnly: false,
            live: ThreadLive(state: i % 3 == 0 ? "running" : "completed", activity: "Working on step \(i)")
        )
    }
    snapshot.updateDirectThreads(summaries, at: now)
    #expect(snapshot.directThreads.count == CompanionThreadSnapshot.maxDirectThreads)
    #expect(snapshot.directListSavedAt == now)

    // Populate more than maxLeadTails threads, each with 45 messages (should keep newest 30).
    for t in 1...8 {
        let msgs = (1...45).map { m in
            PhoneChatMessage(id: m, role: m % 2 == 1 ? .operatorRole : .assistant, text: "Lead \(t) message \(m)", createdAt: "2026-12-17T10:00:00Z")
        }
        let chat = PhoneChat(
            key: t == 1 ? "lead" : "task:t-\(t)",
            thread: PhoneChatThreadInfo(kind: t == 1 ? "lead" : "task", task: t == 1 ? nil : "t-\(t)", title: "Lead \(t)"),
            leadName: "Lead",
            canSend: true,
            busy: false,
            earlier: false,
            messages: msgs
        )
        snapshot.updateLeadTail(from: chat, for: chat.key, title: "Lead \(t)", at: now.addingTimeInterval(Double(t)))
    }
    #expect(snapshot.leadTails.count == CompanionThreadSnapshot.maxLeadTails)
    #expect(snapshot.leadTails["lead"] == nil) // evicted oldest
    #expect(snapshot.leadTails["task:t-8"]?.messages.count == CompanionThreadSnapshot.maxMessagesPerTail)
    #expect(snapshot.leadTails["task:t-8"]?.messages.first?.id == 16)
    #expect(snapshot.leadTails["task:t-8"]?.earlier == true)

    // Populate direct tail with 40 turns (should keep newest 30, hydrate with empty version and running == false).
    let turns = (1...40).map { n in
        DirectTurn(id: n, agent: "Claude", origin: "From Lead", receipt: "used", prompt: "Prompt \(n)", reply: "Reply \(n)", status: "completed")
    }
    let liveDirect = DirectSnapshot(
        chat: summaries[0],
        version: "v-live-99",
        running: true,
        stopping: false,
        waiting: "Queued follow-up",
        held: true,
        holdReason: "The agent stopped with an error.",
        earlier: false,
        turns: turns
    )
    snapshot.updateDirectTail(from: liveDirect, at: now)

    try store.save(snapshot)

    // Pairing isolation: wrong machineId or deviceId returns nil.
    #expect(store.load(machineId: "mac-b", deviceId: "dev-1") == nil)
    #expect(store.load(machineId: "mac-a", deviceId: "dev-2") == nil)

    let loaded = try #require(store.load(machineId: "mac-a", deviceId: "dev-1"))
    #expect(loaded.directThreads.count == CompanionThreadSnapshot.maxDirectThreads)
    #expect(loaded.hydratedDirectSummaries.first?.id == "d-1")
    #expect(loaded.hydratedDirectSummaries.first?.title == "Thread 1")
    #expect(loaded.directListSavedAt == now)

    let hydratedLead = try #require(loaded.hydratedLeadChat(for: "task:t-8"))
    #expect(hydratedLead.chat.messages.count == CompanionThreadSnapshot.maxMessagesPerTail)
    #expect(hydratedLead.chat.busy == false)
    #expect(hydratedLead.chat.canSend == false)

    let hydratedDirect = try #require(loaded.hydratedDirectSnapshot(for: "d-1"))
    #expect(hydratedDirect.snapshot.version.isEmpty)
    #expect(hydratedDirect.snapshot.running == false)
    #expect(hydratedDirect.snapshot.waiting == nil)
    #expect(hydratedDirect.snapshot.held == false)
    #expect(hydratedDirect.snapshot.turns.count == CompanionThreadSnapshot.maxMessagesPerTail)
    #expect(hydratedDirect.snapshot.turns.first?.id == 11)
    #expect(hydratedDirect.snapshot.turns.first?.origin == nil)
    #expect(hydratedDirect.snapshot.turns.first?.receipt == nil)
    #expect(hydratedDirect.snapshot.earlier == true)
}

@Test("CompanionThreadSnapshot structurally excludes credential bodies and high-entropy runs in serialized JSON (H3)")
func threadSnapshotRedactsCredentialsAndPersistsMinimumFields() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-secret-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(
        directory: dir,
        tombstones: CompanionPairingTombstones(),
        writeGate: CompanionThreadSnapshotWriteGate()
    )

    let secretSamples: [(name: String, text: String, canary: String)] = [
        // Codex Round-2 bypass examples
        ("codex r2 quoted db password with space", #"DB_PASSWORD="a demoCanary321""#, "demoCanary321"),
        ("codex r2 curl --user=", "curl --user=demo:demoCanary322 https://example.test", "demoCanary322"),
        ("codex r2 custom service key", "MY_SERVICE_KEY=demoCanary323", "demoCanary323"),
        ("codex r2 cli --password flag", "--password demoCanary324", "demoCanary324"),
        ("codex r2 json cookie header", #"{"Cookie":"sid=demoCanary325"}"#, "demoCanary325"),
        // Codex Round-1 and earlier credential examples
        ("github classic", "ghp_abcdefghijklmnopqrstuvwxyz1234567890", "ghp_abcdefghijklmnopqrstuvwxyz1234567890"),
        ("anthropic/openai", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456", "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456"),
        ("aws access key", "AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"),
        ("jwt", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "dozjgNryP4J3jVmNHl0w5N"),
        ("http bearer", "Authorization: Bearer supersecretrelaytoken0123456789abcdef", "supersecretrelaytoken0123456789abcdef"),
        ("short bearer", "Bearer shorttok998877", "shorttok998877"),
        ("http basic header", "Authorization: Basic dXNlcjpwYXNzMTIz", "dXNlcjpwYXNzMTIz"),
        ("standalone http basic", "Copy Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ== into curl", "QWxhZGRpbjpvcGVuIHNlc2FtZQ=="),
        ("proxy auth", "Proxy-Authorization: Digest canaryProxyDigest99", "canaryProxyDigest99"),
        ("cookie header", "Cookie: session=canaryCookieValue8877; path=/", "canaryCookieValue8877"),
        ("set-cookie header", "Set-Cookie: sid=canarySetCookie6655; HttpOnly", "canarySetCookie6655"),
        ("x-api-key header", "X-API-Key: canaryHeaderApiKey4433", "canaryHeaderApiKey4433"),
        ("curl -u", "curl -u deploy:canaryCurlPass99 https://api.example.test/v1", "canaryCurlPass99"),
        ("access_token=", "access_token=canaryAccessToken1122", "canaryAccessToken1122"),
        ("refresh_token json", #"{"refresh_token": "canaryRefreshToken3344"}"#, "canaryRefreshToken3344"),
        ("camelCase token", "accessToken=canaryCamelToken5566", "canaryCamelToken5566"),
        ("query param token", "https://api.example.test/cb?access_token=canaryQueryToken7788&ok=1", "canaryQueryToken7788"),
        ("password=", "DB_PASSWORD=canaryDbPassword9900", "canaryDbPassword9900"),
        ("password yaml", "password: canaryYamlPass1234", "canaryYamlPass1234"),
        ("secret=", "client_secret=canaryClientSecret5678", "canaryClientSecret5678"),
        ("api_key=", "stripe_api_key=\"canaryApiKeyAssign\"", "canaryApiKeyAssign"),
        ("device_psk=", "device_psk = canaryDevicePskHex", "canaryDevicePskHex"),
        ("pem private key", "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEF"),
        ("openssh private key", "-----BEGIN OPENSSH PRIVATE KEY-----\ncanaryOpenSshKeyBody999\n-----END OPENSSH PRIVATE KEY-----", "canaryOpenSshKeyBody999"),
        ("putty private lines", "Private-Lines: 1\nAAAAIFAKEcanaryPuttyLine", "canaryPuttyLine"),
        ("age secret key", "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ", "AGE-SECRET-KEY-1QQQQQQ"),
        ("base64 key body line", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCcanaryKeyBody123456==", "canaryKeyBody123456"),
        ("npm token", "npm_canaryNpmToken0123456789abcdef", "canaryNpmToken0123456789abcdef"),
        ("google oauth", "ya29.canaryGoogleOauth0123456789abcdef", "canaryGoogleOauth0123456789abcdef"),
        // Additional adversarial & unlabelled high-entropy cases
        ("curl -u tab", "curl -u\tdeploy:canaryTabUser11 https://example.test", "canaryTabUser11"),
        ("curl -u concatenated", "curl -udeploy:canaryConcatUser22 https://example.test", "canaryConcatUser22"),
        ("curl -u quoted", #"curl -u"deploy:canaryQuotedUser33" https://example.test"#, "canaryQuotedUser33"),
        ("url embedded credentials", "https://alice:canaryUrlPass44@internal.example.test/v1", "canaryUrlPass44"),
        ("zero-width keyword split", "p\u{200B}assword = canaryZeroWidth55", "canaryZeroWidth55"),
        ("fullwidth keyword", "ＰＡＳＳＷＯＲＤ=canaryFullwidth66", "canaryFullwidth66"),
        ("multiline body with custom pass", "Line 1 benign\nCUSTOM_PASS=\"with spaces canaryMultiPass77\"\nLine 3 benign", "canaryMultiPass77"),
        ("credential word", "Saved credential value canaryCredWord88", "canaryCredWord88"),
        ("raw high-entropy mixed token", "Paste this value: Kf9mP2vQ7nR4tW8yB5cF1hJ6", "Kf9mP2vQ7nR4tW8yB5cF1hJ6"),
        ("raw 32-char hex secret", "Digest is 9f86d081884c7d659a2feaa0c55ad015", "9f86d081884c7d659a2feaa0c55ad015"),
        ("raw base64 value in assignment", "val=dXNlcjpwYXNzMTIzNDU2Nzg5MA==", "dXNlcjpwYXNzMTIzNDU2Nzg5MA=="),
        ("raw random symbol password", "Use aB3$kL9!mN2@pQ5#rS8%tU1 tomorrow", "aB3$kL9!mN2@pQ5#rS8%tU1"),
        ("raw sendgrid-shaped blob", "Blob SG.aBcDeFgHiJkLmNoP.1234567890aBcDeF", "1234567890aBcDeF"),
    ]

    var snapshot = CompanionThreadSnapshot(machineId: "mac-sec", deviceId: "dev-sec")
    let now = Date()
    let summary = DirectChatSummary(
        id: "d-sec",
        agent: "Claude",
        title: "Use Basic dXNlcjpwYXNzMTIz here",
        project: "toolroll",
        changed: 7,
        readOnly: false,
        live: ThreadLive(state: "failed", activity: "Running secret step", problem: "Bad key AKIAIOSFODNN7EXAMPLE")
    )
    snapshot.updateDirectThreads([summary], at: now)

    // Split secret samples across 3 Lead tails so every single one stays within maxMessagesPerTail (30).
    let chunkSize = 20
    var chunkIndex = 0
    for start in stride(from: 0, to: secretSamples.count, by: chunkSize) {
        chunkIndex += 1
        let end = min(start + chunkSize, secretSamples.count)
        let msgs = secretSamples[start..<end].enumerated().map { offset, sample in
            PhoneChatMessage(id: start + offset + 1, role: offset % 2 == 0 ? .operatorRole : .assistant, text: "Debug \(sample.text)", createdAt: "2026-12-17T10:00:00Z")
        }
        let key = chunkIndex == 1 ? "lead" : "task:t-sec-\(chunkIndex)"
        let chat = PhoneChat(
            key: key,
            thread: PhoneChatThreadInfo(kind: chunkIndex == 1 ? "lead" : "task", task: chunkIndex == 1 ? nil : "t-sec-\(chunkIndex)", title: "Thread \(chunkIndex)"),
            leadName: "Lead",
            canSend: true,
            busy: false,
            earlier: false,
            messages: msgs
        )
        snapshot.updateLeadTail(from: chat, for: key, title: "Thread \(chunkIndex)", at: now)
    }

    // Add a dedicated Lead tail checking conservative keyword exclusion vs safe benign prose.
    let policyChat = PhoneChat(
        key: "task:t-policy",
        thread: PhoneChatThreadInfo(kind: "task", task: "t-policy", title: "UI Polish"),
        leadName: "Lead",
        canSend: true,
        busy: false,
        earlier: false,
        messages: [
            PhoneChatMessage(id: 901, role: .assistant, text: "Basic setup is complete.", createdAt: "2026-12-17T10:01:00Z"),
            PhoneChatMessage(id: 902, role: .operatorRole, text: "Reset password flow and session cookie handling.", createdAt: "2026-12-17T10:02:00Z"),
            PhoneChatMessage(id: 903, role: .assistant, text: "Verified DirectChatView.swift compiles cleanly.", createdAt: "2026-12-17T10:03:00Z"),
            PhoneChatMessage(id: 904, role: .operatorRole, text: "Updated ios/ToolrollCompanion/LeadChatView.swift and ran 453 checks.", createdAt: "2026-12-17T10:04:00Z"),
        ]
    )
    snapshot.updateLeadTail(from: policyChat, for: "task:t-policy", title: "UI Polish", at: now)

    let directTurns = [
        DirectTurn(
            id: 1,
            agent: "Claude",
            origin: "From Lead",
            receipt: "used",
            prompt: #"DB_PASSWORD="a demoCanary321""#,
            reply: #"{"Cookie":"sid=demoCanary325"}"#,
            status: "completed"
        ),
        DirectTurn(
            id: 2,
            agent: "Claude",
            origin: "You",
            receipt: "used",
            prompt: "Check layout alignment on iPhone.",
            reply: "Verified DirectChatView.swift compiles cleanly.",
            status: "completed"
        ),
        DirectTurn(
            id: 3,
            agent: "Claude",
            prompt: "Still waiting for output.",
            reply: "",
            status: "running"
        ),
    ]
    snapshot.updateDirectTail(from: DirectSnapshot(chat: summary, version: "v1", running: false, stopping: false, earlier: false, turns: directTurns), at: now)

    try store.save(snapshot)

    let rawPath = dir.appendingPathComponent(CompanionThreadSnapshotStore.fileName(machineId: "mac-sec", deviceId: "dev-sec"))
    let rawData = try Data(contentsOf: rawPath)
    let rawText = String(decoding: rawData, as: UTF8.self)

    // 1. No credential canary (and no partial text from any excluded body) may appear anywhere in serialized JSON.
    for sample in secretSamples {
        #expect(!rawText.contains(sample.canary), "\(sample.name) leaked into serialized snapshot JSON")
    }
    #expect(!rawText.contains("Line 1 benign"))
    #expect(!rawText.contains("Basic setup is complete."))
    #expect(!rawText.contains("Reset password flow"))

    // 2. Inspect serialized JSON structure to verify empty body + notCached marker and minimum fields.
    let json = try #require(try JSONSerialization.jsonObject(with: rawData) as? [String: Any])
    #expect(json["v"] as? Int == CompanionThreadSnapshot.version)

    let serializedThreads = try #require(json["directThreads"] as? [[String: Any]])
    let firstThread = try #require(serializedThreads.first)
    #expect(firstThread["changed"] == nil)
    #expect(firstThread["activity"] == nil)
    #expect(firstThread["problem"] == nil)
    #expect(firstThread["title"] as? String == "")
    #expect(firstThread["titleNotCached"] as? Bool == true)

    let serializedDirectTails = try #require(json["directTails"] as? [String: [String: Any]])
    let serializedTurns = try #require(serializedDirectTails["d-sec"]?["turns"] as? [[String: Any]])
    let firstTurn = try #require(serializedTurns.first)
    #expect(firstTurn["origin"] == nil)
    #expect(firstTurn["receipt"] == nil)
    #expect(firstTurn["status"] == nil)
    #expect(firstTurn["prompt"] as? String == "")
    #expect(firstTurn["reply"] as? String == "")
    #expect(firstTurn["promptNotCached"] as? Bool == true)
    #expect(firstTurn["replyNotCached"] as? Bool == true)

    let secondTurn = serializedTurns[1]
    #expect(secondTurn["prompt"] as? String == "Check layout alignment on iPhone.")
    #expect(secondTurn["reply"] as? String == "Verified DirectChatView.swift compiles cleanly.")
    #expect(secondTurn["promptNotCached"] as? Bool == false)
    #expect(secondTurn["replyNotCached"] as? Bool == false)

    let thirdTurn = serializedTurns[2]
    #expect(thirdTurn["reply"] as? String == "")
    #expect(thirdTurn["replyNotCached"] as? Bool == false)

    let serializedLeadTails = try #require(json["leadTails"] as? [String: [String: Any]])
    let policyMsgs = try #require(serializedLeadTails["task:t-policy"]?["messages"] as? [[String: Any]])
    #expect(policyMsgs[0]["text"] as? String == "")
    #expect(policyMsgs[0]["notCached"] as? Bool == true)
    #expect(policyMsgs[1]["text"] as? String == "")
    #expect(policyMsgs[1]["notCached"] as? Bool == true)
    #expect(policyMsgs[2]["text"] as? String == "Verified DirectChatView.swift compiles cleanly.")
    #expect(policyMsgs[2]["notCached"] as? Bool == false)
    #expect(policyMsgs[3]["text"] as? String == "Updated ios/ToolrollCompanion/LeadChatView.swift and ran 453 checks.")
    #expect(policyMsgs[3]["notCached"] as? Bool == false)

    // 3. Cold-open hydration renders placeholder text for notCached entries while keeping genuine empties empty.
    let loaded = try #require(store.load(machineId: "mac-sec", deviceId: "dev-sec"))
    #expect(loaded.hydratedDirectSummaries.first?.title == CompanionThreadSnapshot.notCachedTitle)
    let hydratedPolicy = try #require(loaded.hydratedLeadChat(for: "task:t-policy"))
    #expect(hydratedPolicy.chat.messages[0].text == CompanionThreadSnapshot.notCachedMessage)
    #expect(hydratedPolicy.chat.messages[1].text == CompanionThreadSnapshot.notCachedMessage)
    #expect(hydratedPolicy.chat.messages[2].text == "Verified DirectChatView.swift compiles cleanly.")
    let hydratedDirect = try #require(loaded.hydratedDirectSnapshot(for: "d-sec"))
    #expect(hydratedDirect.snapshot.turns[0].prompt == CompanionThreadSnapshot.notCachedMessage)
    #expect(hydratedDirect.snapshot.turns[0].reply == CompanionThreadSnapshot.notCachedMessage)
    #expect(hydratedDirect.snapshot.turns[1].reply == "Verified DirectChatView.swift compiles cleanly.")
    #expect(hydratedDirect.snapshot.turns[2].reply == "")

    // 4. Defense in depth: directly constructed unredacted snapshot is structurally scrubbed inside store.save().
    let rawUnredacted = CompanionThreadSnapshot(
        machineId: "mac-sec",
        deviceId: "dev-sec",
        savedAt: now,
        directTails: [
            "d-raw": CompanionThreadSnapshot.DirectThreadTail(
                id: "d-raw",
                title: "MY_SERVICE_KEY=canaryRawTitle",
                agent: "Claude",
                project: "toolroll",
                readOnly: false,
                savedAt: now,
                earlier: false,
                turns: [
                    CompanionThreadSnapshot.DirectTurnTail(
                        id: 1,
                        agent: "Claude",
                        prompt: "--password canaryDirectBypass1",
                        reply: "curl --user=demo:canaryDirectBypass2 https://example.test"
                    ),
                ]
            ),
        ]
    )
    try store.save(rawUnredacted)
    let rawTextAfter = try String(contentsOf: rawPath, encoding: .utf8)
    #expect(!rawTextAfter.contains("canaryRawTitle"))
    #expect(!rawTextAfter.contains("canaryDirectBypass1"))
    #expect(!rawTextAfter.contains("canaryDirectBypass2"))
    let afterJSON = try #require(try JSONSerialization.jsonObject(with: Data(rawTextAfter.utf8)) as? [String: Any])
    let rawTailJSON = try #require((afterJSON["directTails"] as? [String: [String: Any]])?["d-raw"])
    #expect(rawTailJSON["title"] as? String == "")
    #expect(rawTailJSON["titleNotCached"] as? Bool == true)
    let rawTurnJSON = try #require((rawTailJSON["turns"] as? [[String: Any]])?.first)
    #expect(rawTurnJSON["prompt"] as? String == "")
    #expect(rawTurnJSON["reply"] as? String == "")
    #expect(rawTurnJSON["promptNotCached"] as? Bool == true)
    #expect(rawTurnJSON["replyNotCached"] as? Bool == true)

    // 5. Legacy v2 snapshot files on disk are ignored on load so older partially-redacted caches cannot resurface.
    let legacyV2JSON = #"{"v":2,"machineId":"mac-sec","deviceId":"dev-sec","savedAt":1800000000000,"directThreads":[],"leadTails":{},"directTails":{}}"#
    try Data(legacyV2JSON.utf8).write(to: rawPath)
    #expect(store.load(machineId: "mac-sec", deviceId: "dev-sec") == nil)
}

@Test("Sign-out tombstones the pairing so late saves cannot resurrect cleared thread snapshots")
func threadSnapshotClearedOnSignOutAndTombstoned() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-signout-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(
        directory: dir,
        tombstones: CompanionPairingTombstones(),
        writeGate: CompanionThreadSnapshotWriteGate()
    )

    var snapshot = CompanionThreadSnapshot(machineId: "mac-1", deviceId: "dev-old")
    snapshot.updateDirectThreads([
        DirectChatSummary(id: "d-1", agent: "Claude", title: "Fix scroll", project: "toolroll", changed: 0, readOnly: false),
    ], at: Date())
    try store.save(snapshot)
    #expect(store.load(machineId: "mac-1", deviceId: "dev-old") != nil)

    // Sign out / remove pairing clears the file and buries the pairing key.
    store.delete(machineId: "mac-1", deviceId: "dev-old")
    #expect(store.load(machineId: "mac-1", deviceId: "dev-old") == nil)

    // A late background save for the deleted pairing is silently dropped.
    try store.save(snapshot)
    #expect(store.load(machineId: "mac-1", deviceId: "dev-old") == nil)

    // A new pairing (fresh deviceId) still persists normally.
    var fresh = CompanionThreadSnapshot(machineId: "mac-1", deviceId: "dev-new")
    fresh.updateDirectThreads([
        DirectChatSummary(id: "d-2", agent: "Codex", title: "New session", project: "toolroll", changed: 0, readOnly: false),
    ], at: Date())
    try store.save(fresh)
    #expect(store.load(machineId: "mac-1", deviceId: "dev-new")?.directThreads.first?.id == "d-2")
}

@Test("Access refusals and vanished Direct Chat threads purge both list entries and tails on disk (H1)")
func threadSnapshotAccessRefusalsAndVanishedThreads() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-h1-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(
        directory: dir,
        tombstones: CompanionPairingTombstones(),
        writeGate: CompanionThreadSnapshotWriteGate()
    )

    var snapshot = CompanionThreadSnapshot(machineId: "mac-1", deviceId: "dev-1")
    let now = Date()
    let summaryA = DirectChatSummary(id: "d-a", agent: "Claude", title: "Secret A", project: "p", changed: 0, readOnly: false)
    let summaryB = DirectChatSummary(id: "d-b", agent: "Codex", title: "Allowed B", project: "p", changed: 0, readOnly: false)
    snapshot.updateDirectThreads([summaryA, summaryB], at: now)
    snapshot.updateDirectTail(from: DirectSnapshot(chat: summaryA, version: "1", running: false, stopping: false, earlier: false, turns: [
        DirectTurn(id: 1, agent: "Claude", prompt: "Restricted prompt A", reply: "Restricted reply A"),
    ]), at: now)
    snapshot.updateDirectTail(from: DirectSnapshot(chat: summaryB, version: "1", running: false, stopping: false, earlier: false, turns: [
        DirectTurn(id: 1, agent: "Codex", prompt: "Allowed prompt B", reply: "Allowed reply B"),
    ]), at: now)

    let leadChat = PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead", title: "Lead"), leadName: "Lead", canSend: true, busy: false, earlier: false, messages: [
        PhoneChatMessage(id: 1, role: .assistant, text: "Lead reply", createdAt: "2026-12-17T10:00:00Z"),
    ])
    let taskChat = PhoneChat(key: "task:t-1", thread: PhoneChatThreadInfo(kind: "task", task: "t-1", title: "Task 1"), leadName: "Lead", canSend: true, busy: false, earlier: false, messages: [])
    snapshot.updateLeadTail(from: leadChat, for: "lead", title: "Lead", at: now)
    snapshot.updateLeadTail(from: taskChat, for: "task:t-1", title: "Task 1", at: now)

    // 1. A thread disappearing from the authorized list purges its persisted tail immediately.
    let vanished = snapshot.updateDirectThreads([summaryB], at: now.addingTimeInterval(10))
    #expect(vanished == ["d-a"])
    #expect(snapshot.directTails["d-a"] == nil)
    #expect(snapshot.hydratedDirectSnapshot(for: "d-a") == nil)
    #expect(snapshot.directTails["d-b"] != nil)
    try store.save(snapshot)
    let afterListRefresh = try #require(store.load(machineId: "mac-1", deviceId: "dev-1"))
    #expect(afterListRefresh.hydratedDirectSnapshot(for: "d-a") == nil)
    #expect(afterListRefresh.hydratedDirectSnapshot(for: "d-b") != nil)

    // 2. Direct Chat refusal (`not_allowed`) purges all remaining Direct Chat entries & tails while keeping Lead tails.
    snapshot.forgetAllDirect()
    try store.save(snapshot)
    let afterNotAllowed = try #require(store.load(machineId: "mac-1", deviceId: "dev-1"))
    #expect(afterNotAllowed.directThreads.isEmpty)
    #expect(afterNotAllowed.directTails.isEmpty)
    #expect(afterNotAllowed.directListSavedAt == nil)
    #expect(afterNotAllowed.hydratedDirectSnapshot(for: "d-b") == nil)
    #expect(afterNotAllowed.leadTails["lead"] != nil)

    // 3. Lead thread refusal scrubs only that thread; `.notApprover` scrubs everything.
    snapshot.forget(.thread, threadKeys: ["task:t-1"])
    #expect(snapshot.leadTails["task:t-1"] == nil)
    #expect(snapshot.leadTails["lead"] != nil)

    snapshot.forget(.notApprover, threadKeys: [])
    #expect(snapshot.directThreads.isEmpty)
    #expect(snapshot.leadTails.isEmpty)
    #expect(snapshot.directTails.isEmpty)
    #expect(snapshot.directListSavedAt == nil)
}

@Test("Serialized per-pairing revisions prevent delayed background writes from restoring refused messages (H2)")
func threadSnapshotWriteSerializationRejectsStaleWrites() async throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-h2-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(
        directory: dir,
        tombstones: CompanionPairingTombstones(),
        writeGate: CompanionThreadSnapshotWriteGate()
    )

    let now = Date()
    let secretSummary = DirectChatSummary(id: "d-secret", agent: "Claude", title: "Restricted chat", project: "p", changed: 0, readOnly: false)

    // Revision 1 captures a snapshot containing a soon-to-be-refused Direct Chat.
    var dirty = CompanionThreadSnapshot(machineId: "mac-1", deviceId: "dev-1")
    dirty.updateDirectThreads([secretSummary], at: now)
    dirty.updateDirectTail(from: DirectSnapshot(chat: secretSummary, version: "v1", running: false, stopping: false, earlier: false, turns: [
        DirectTurn(id: 1, agent: "Claude", prompt: "Confidential", reply: "Must not return"),
    ]), at: now)
    let rev1 = store.nextRevision(machineId: "mac-1", deviceId: "dev-1")

    // Access is refused before rev1 lands: rev2 claims the next revision and synchronously flushes the scrubbed snapshot.
    var clean = dirty
    clean.forgetAllDirect()
    let rev2 = store.nextRevision(machineId: "mac-1", deviceId: "dev-1")
    let flushed = try store.save(clean, revision: rev2)
    #expect(flushed == true)

    // Delayed background save from rev1 runs last: rejected cleanly; disk retains clean snapshot.
    let staleLanded = try store.save(dirty, revision: rev1)
    #expect(staleLanded == false)

    let loaded = try #require(store.load(machineId: "mac-1", deviceId: "dev-1"))
    #expect(loaded.directThreads.isEmpty)
    #expect(loaded.directTails.isEmpty)

    // Claiming rev4 before rev3 even writes drops rev3 so stale data never touches disk transiently.
    let rev3 = store.nextRevision(machineId: "mac-1", deviceId: "dev-1")
    let rev4 = store.nextRevision(machineId: "mac-1", deviceId: "dev-1")
    #expect(try store.save(dirty, revision: rev3) == false)
    #expect(try store.save(clean, revision: rev4) == true)

    // Concurrent race stress: many delayed stale tasks run in parallel with the latest clean flush.
    var staleRevs: [UInt64] = []
    for _ in 0..<16 {
        staleRevs.append(store.nextRevision(machineId: "mac-1", deviceId: "dev-1"))
    }
    let finalRev = store.nextRevision(machineId: "mac-1", deviceId: "dev-1")
    let dirtyCopy = dirty
    let cleanCopy = clean
    await withTaskGroup(of: Void.self) { group in
        for staleRev in staleRevs {
            group.addTask {
                _ = try? store.save(dirtyCopy, revision: staleRev)
            }
        }
        group.addTask {
            _ = try? store.save(cleanCopy, revision: finalRev)
        }
    }
    let afterRace = try #require(store.load(machineId: "mac-1", deviceId: "dev-1"))
    #expect(afterRace.directThreads.isEmpty)
    #expect(afterRace.directTails.isEmpty)
}

@Test("OrderedReadGate drops out-of-order concurrent thread-list responses and voids pre-refusal reads (M3)")
func orderedReadGatePreventsStaleOverwrite() {
    var gate = OrderedReadGate()
    let olderReplay = gate.begin()
    let newerPush = gate.begin()

    // Newer push refresh lands first, then older replay lands second and is rejected.
    #expect(gate.accept(newerPush) == true)
    #expect(gate.accept(olderReplay) == false)

    // An older transient failure does not overwrite newer state, while an access refusal still applies.
    #expect(gate.acceptsFailure(olderReplay, isRefusal: false) == false)
    #expect(gate.acceptsFailure(olderReplay, isRefusal: true) == true)

    // Invalidation (access change / pairing switch) voids all previously issued tickets.
    let inFlightBeforeRefusal = gate.begin()
    gate.invalidate()
    #expect(gate.accept(inFlightBeforeRefusal) == false)
    #expect(gate.acceptsFailure(inFlightBeforeRefusal, isRefusal: true) == false)

    let freshAfterReset = gate.begin()
    #expect(gate.accept(freshAfterReset) == true)
}

@Test("DirectSnapshotMemoryCache bounds entries with LRU eviction and caps retained turn tails (M5)")
func directSnapshotMemoryCacheBoundsEntriesAndTurns() {
    var cache = DirectSnapshotMemoryCache(maxEntries: 12, maxTurnsPerEntry: 30, maxTextCharacters: 200)
    let now = Date(timeIntervalSince1970: 1_800_000_000)

    func makeLiveSnapshot(id: String, turns: Int) -> DirectSnapshot {
        let summary = DirectChatSummary(id: id, agent: "Claude", title: "Chat \(id)", project: "toolroll")
        let items = (1...turns).map { n in
            DirectTurn(
                id: n,
                agent: "Claude",
                origin: "From Lead",
                receipt: "used",
                prompt: "Prompt \(n)",
                reply: String(repeating: "x", count: 350),
                problem: "Old problem",
                retryable: true,
                status: "failed"
            )
        }
        return DirectSnapshot(
            chat: summary,
            version: "v-live-\(id)",
            running: true,
            stopping: false,
            waiting: "Hidden held message",
            held: true,
            holdReason: "Stopped",
            earlier: false,
            turns: items
        )
    }

    // Browse 100 large conversations without switching Macs.
    for i in 1...100 {
        cache.store(makeLiveSnapshot(id: "d-\(i)", turns: 45), at: now.addingTimeInterval(Double(i)))
        if i == 12 {
            // Touch d-1 so d-2 becomes least-recently-used before d-13 arrives.
            _ = cache.snapshot(for: "d-1")
        }
    }

    #expect(cache.count == 12)
    #expect(cache.peek(for: "d-1") == nil)
    #expect(cache.peek(for: "d-88") == nil)
    #expect(cache.peek(for: "d-89") != nil)
    #expect(cache.peek(for: "d-100") != nil)

    // Verify retained entry is a bounded, non-authoritative preview tail.
    let latest = cache.snapshot(for: "d-100")!
    #expect(latest.snapshot.turns.count == 30)
    #expect(latest.snapshot.turns.first?.id == 16)
    #expect(latest.snapshot.earlier == true)
    #expect(latest.snapshot.version.isEmpty)
    #expect(latest.snapshot.running == false)
    #expect(latest.snapshot.waiting == nil)
    #expect(latest.snapshot.held == false)
    #expect(latest.snapshot.turns.last?.reply.count == 200)
    #expect(latest.snapshot.turns.last?.truncated == true)

    // Access pruning drops vanished IDs and reports them.
    let removed = cache.retainOnly(["d-100", "d-99"])
    #expect(removed.count == 10)
    #expect(cache.ids == ["d-100", "d-99"])

    cache.remove(id: "d-99")
    #expect(cache.ids == ["d-100"])

    cache.removeAll()
    #expect(cache.count == 0)
}

@Test("Thread-list freshness is tracked separately from Lead and Direct message-tail freshness (L1)")
func threadListFreshnessTrackedSeparatelyFromTails() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-l1-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(
        directory: dir,
        tombstones: CompanionPairingTombstones(),
        writeGate: CompanionThreadSnapshotWriteGate()
    )

    let listTime = Date(timeIntervalSince1970: 1_800_000_000)
    let leadTime = listTime.addingTimeInterval(86_400)
    let directTailTime = listTime.addingTimeInterval(172_800)

    var snapshot = CompanionThreadSnapshot(machineId: "mac-1", deviceId: "dev-1")
    let summary = DirectChatSummary(id: "d-1", agent: "Claude", title: "Thread 1", project: "toolroll")
    snapshot.updateDirectThreads([summary], at: listTime)
    #expect(snapshot.directListSavedAt == listTime)

    let lead = PhoneChat(
        key: "lead",
        thread: PhoneChatThreadInfo(kind: "lead", title: "Lead"),
        leadName: "Lead",
        canSend: true,
        busy: false,
        earlier: false,
        messages: [PhoneChatMessage(id: 1, role: .assistant, text: "New lead update", createdAt: "2026-12-18T10:00:00Z")]
    )
    snapshot.updateLeadTail(from: lead, for: "lead", title: "Lead", at: leadTime)
    #expect(snapshot.directListSavedAt == listTime)

    snapshot.updateDirectTail(
        from: DirectSnapshot(chat: summary, version: "v2", running: false, stopping: false, earlier: false, turns: []),
        at: directTailTime
    )
    #expect(snapshot.directListSavedAt == listTime)

    try store.save(snapshot)
    let loaded = try #require(store.load(machineId: "mac-1", deviceId: "dev-1"))
    #expect(loaded.directListSavedAt == listTime)
    #expect(loaded.leadTails["lead"]?.savedAt == leadTime)
    #expect(loaded.directTails["d-1"]?.savedAt == directTailTime)
}

@Test("Cold-open snapshot load and hydration paints 40 threads and 18 message tails in low milliseconds")
func threadSnapshotColdOpenPerformance() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-perf-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(
        directory: dir,
        tombstones: CompanionPairingTombstones(),
        writeGate: CompanionThreadSnapshotWriteGate()
    )

    let now = Date()
    var snapshot = CompanionThreadSnapshot(machineId: "mac-perf", deviceId: "dev-perf")
    let summaries = (1...CompanionThreadSnapshot.maxDirectThreads).map { i in
        DirectChatSummary(
            id: "d-\(i)",
            agent: i % 2 == 0 ? "Codex" : "Claude",
            title: "Thread \(i): Improve iOS scrolling and reconnect",
            project: "toolroll",
            changed: i % 3,
            readOnly: false,
            live: ThreadLive(state: "completed", activity: "Finished pass \(i)")
        )
    }
    snapshot.updateDirectThreads(summaries, at: now)

    for i in 1...CompanionThreadSnapshot.maxLeadTails {
        let msgs = (1...CompanionThreadSnapshot.maxMessagesPerTail).map { m in
            PhoneChatMessage(
                id: m,
                role: m % 2 == 1 ? .operatorRole : .assistant,
                text: "Message \(m) in thread \(i) with realistic status summary and next step.",
                createdAt: "2026-12-17T10:00:00Z"
            )
        }
        let key = i == 1 ? "lead" : "task:t-\(i)"
        let chat = PhoneChat(
            key: key,
            thread: PhoneChatThreadInfo(kind: i == 1 ? "lead" : "task", task: i == 1 ? nil : "t-\(i)", title: "Thread \(i)"),
            leadName: "Lead",
            canSend: true,
            busy: false,
            earlier: true,
            messages: msgs
        )
        snapshot.updateLeadTail(from: chat, for: key, title: "Thread \(i)", at: now)
    }

    for i in 1...CompanionThreadSnapshot.maxDirectTails {
        let turns = (1...CompanionThreadSnapshot.maxMessagesPerTail).map { n in
            DirectTurn(
                id: n,
                agent: "Claude",
                prompt: "Check module \(i) item \(n)",
                reply: "Verified `module_\(i).swift` item \(n) and kept UI minimal.",
                status: "completed"
            )
        }
        snapshot.updateDirectTail(
            from: DirectSnapshot(chat: summaries[i - 1], version: "v-\(i)", running: false, stopping: false, earlier: true, turns: turns),
            at: now
        )
    }

    try store.save(snapshot)
    let fileURL = dir.appendingPathComponent(CompanionThreadSnapshotStore.fileName(machineId: "mac-perf", deviceId: "dev-perf"))
    let fileBytes = (try Data(contentsOf: fileURL)).count

    let clock = ContinuousClock()
    var samplesMs: [Double] = []
    for _ in 0..<20 {
        let elapsed = clock.measure {
            if let loaded = store.load(machineId: "mac-perf", deviceId: "dev-perf") {
                _ = loaded.hydratedDirectSummaries
                _ = loaded.hydratedLeadChat(for: "lead")
                for id in loaded.directTails.keys {
                    _ = loaded.hydratedDirectSnapshot(for: id)
                }
            }
        }
        let ms = Double(elapsed.components.seconds) * 1_000.0 + Double(elapsed.components.attoseconds) / 1e15
        samplesMs.append(ms)
    }
    let sorted = samplesMs.sorted()
    let medianMs = sorted[sorted.count / 2]
    let meanMs = samplesMs.reduce(0, +) / Double(samplesMs.count)
    print(String(
        format: "[SnapshotBench] payload=%d B (40 threads, 6 lead tails, 12 direct tails x 30 msgs) load+hydrate median=%.2fms mean=%.2fms max=%.2fms",
        fileBytes, medianMs, meanMs, sorted.last ?? 0
    ))
    #expect(medianMs < 50.0)
}

@Test("Individual Direct Chat refusal invalidates outstanding list and read tickets so delayed replies cannot restore refused metadata or turns (H1)")
func directChatIndividualRefusalVoidsOutstandingListAndReadTickets() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-h1-list-race-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(
        directory: dir,
        tombstones: CompanionPairingTombstones(),
        writeGate: CompanionThreadSnapshotWriteGate()
    )

    let now = Date(timeIntervalSince1970: 1_800_000_000)
    var fence = CompanionSessionFence()
    fence.enter("mac-a\u{0}dev-1")
    let pairingTicket = try #require(fence.ticket())

    var coordinator = DirectChatAccessCoordinator()
    var persisted: CompanionThreadSnapshot? = CompanionThreadSnapshot(machineId: "mac-a", deviceId: "dev-1")

    let restricted = DirectChatSummary(id: "d-restricted", agent: "Claude", title: "Restricted title", project: "private", changed: 1, readOnly: false)
    let allowed = DirectChatSummary(id: "d-allowed", agent: "Codex", title: "Allowed title", project: "public", changed: 0, readOnly: false)

    // Initial authorized list and tail cached in memory and on disk.
    let initialListTicket = coordinator.beginListRead()
    let initialReadTicket = coordinator.beginThreadRead()
    let appliedInitial = coordinator.applyList([restricted, allowed], ticket: initialListTicket, pairingTicket: pairingTicket, fence: fence, at: now, persisted: &persisted)
    #expect(appliedInitial.applied)
    let restrictedSnap = DirectSnapshot(chat: restricted, version: "v1", running: false, stopping: false, earlier: false, turns: [
        DirectTurn(id: 1, agent: "Claude", prompt: "Private question", reply: "Private answer"),
    ])
    #expect(coordinator.recordSnapshot(restrictedSnap, readTicket: initialReadTicket, pairingTicket: pairingTicket, fence: fence, at: now, persisted: &persisted))
    try store.save(try #require(persisted), revision: store.nextRevision(machineId: "mac-a", deviceId: "dev-1"))

    // 1. An outstanding list request AND an outstanding read request start BEFORE the thread is refused.
    let staleListTicket = coordinator.beginListRead()
    let staleReadTicket = coordinator.beginThreadRead()

    // 2. Individual refusal (`not_found`) runs through the ONE purge function.
    let refusal = try #require(DirectAccessRefusal.of(CompanionRPCError(code: "not_found", message: "Not found"), threadId: "d-restricted"))
    let purged = try #require(coordinator.purge(refusal, pairingTicket: pairingTicket, fence: fence, persisted: &persisted))
    #expect(purged.markdownClear == .thread("d-restricted"))
    #expect(purged.shouldFlushSnapshot == true)
    try store.save(try #require(persisted), revision: store.nextRevision(machineId: "mac-a", deviceId: "dev-1"))

    // 3. Delayed list response started before refusal arrives with restricted metadata -> MUST be rejected!
    let delayedListResult = coordinator.applyList(
        [restricted, allowed],
        ticket: staleListTicket,
        pairingTicket: pairingTicket,
        fence: fence,
        at: now.addingTimeInterval(5),
        persisted: &persisted
    )
    #expect(delayedListResult.applied == false)
    #expect(coordinator.directList?.map(\.id) == ["d-allowed"])
    #expect(persisted?.directThreads.map(\.id) == ["d-allowed"])

    // 4. Delayed read response started before refusal arrives -> MUST be rejected!
    let delayedReadApplied = coordinator.recordSnapshot(
        restrictedSnap,
        readTicket: staleReadTicket,
        pairingTicket: pairingTicket,
        fence: fence,
        at: now.addingTimeInterval(5),
        persisted: &persisted
    )
    #expect(delayedReadApplied == false)
    #expect(coordinator.cachedSnapshot(for: "d-restricted", persisted: persisted) == nil)

    // Disk remains scrubbed.
    let reloaded = try #require(store.load(machineId: "mac-a", deviceId: "dev-1"))
    #expect(reloaded.directThreads.map(\.id) == ["d-allowed"])
    #expect(reloaded.hydratedDirectSnapshot(for: "d-restricted") == nil)

    // 5. A fresh list started AFTER the refusal applies normally.
    let freshListTicket = coordinator.beginListRead()
    let freshApplied = coordinator.applyList([allowed], ticket: freshListTicket, pairingTicket: pairingTicket, fence: fence, at: now.addingTimeInterval(10), persisted: &persisted)
    #expect(freshApplied.applied == true)
    #expect(coordinator.directList?.map(\.id) == ["d-allowed"])
}

@Test("Direct Chat diff refusals (not_found and not_allowed) purge cached conversations from memory and disk so offline reopen exposes nothing (H1)")
func directChatDiffRefusalPurgesCachedConversationFromMemoryAndDisk() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-h1-diff-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(
        directory: dir,
        tombstones: CompanionPairingTombstones(),
        writeGate: CompanionThreadSnapshotWriteGate()
    )

    let now = Date(timeIntervalSince1970: 1_800_000_000)
    var fence = CompanionSessionFence()
    fence.enter("mac-a\u{0}dev-1")
    let pairingTicket = try #require(fence.ticket())

    var coordinator = DirectChatAccessCoordinator()
    var persisted: CompanionThreadSnapshot? = CompanionThreadSnapshot(machineId: "mac-a", deviceId: "dev-1")

    let chat1 = DirectChatSummary(id: "d-proj-1", agent: "Claude", title: "Project A work", project: "proj-a", changed: 2, readOnly: false)
    let chat2 = DirectChatSummary(id: "d-proj-2", agent: "Codex", title: "Project B work", project: "proj-b", changed: 1, readOnly: false)

    let listTicket = coordinator.beginListRead()
    _ = coordinator.applyList([chat1, chat2], ticket: listTicket, pairingTicket: pairingTicket, fence: fence, at: now, persisted: &persisted)
    let readTicket = coordinator.beginThreadRead()
    for chat in [chat1, chat2] {
        let snap = DirectSnapshot(chat: chat, version: "v1", running: false, stopping: false, earlier: false, turns: [
            DirectTurn(id: 1, agent: chat.agent, prompt: "Prompt for \(chat.id)", reply: "Reply for \(chat.id)"),
        ])
        #expect(coordinator.recordSnapshot(snap, readTicket: readTicket, pairingTicket: pairingTicket, fence: fence, at: now, persisted: &persisted))
    }
    try store.save(try #require(persisted), revision: store.nextRevision(machineId: "mac-a", deviceId: "dev-1"))

    // 1. User opens Changes on d-proj-1 after losing project access -> `chat.direct.diff` returns `not_found`.
    let diffNotFound = CompanionRPCError(code: "not_found", message: "Chat not found")
    let threadRefusal = try #require(DirectAccessRefusal.of(diffNotFound, threadId: "d-proj-1"))
    #expect(threadRefusal == .thread("d-proj-1"))
    let purge1 = try #require(coordinator.purge(threadRefusal, pairingTicket: pairingTicket, fence: fence, persisted: &persisted))
    #expect(purge1.shouldFlushSnapshot == true)
    #expect(coordinator.lastEvent?.affects(threadId: "d-proj-1") == true)
    #expect(coordinator.lastEvent?.affects(threadId: "d-proj-2") == false)
    try store.save(try #require(persisted), revision: store.nextRevision(machineId: "mac-a", deviceId: "dev-1"))

    // Offline reopen from disk exposes ZERO previous messages for d-proj-1, while d-proj-2 remains.
    let afterNotFound = try #require(store.load(machineId: "mac-a", deviceId: "dev-1"))
    #expect(coordinator.cachedSnapshot(for: "d-proj-1", persisted: afterNotFound) == nil)
    #expect(afterNotFound.hydratedDirectSnapshot(for: "d-proj-1") == nil)
    #expect(afterNotFound.directThreads.map(\.id) == ["d-proj-2"])
    #expect(afterNotFound.hydratedDirectSnapshot(for: "d-proj-2") != nil)

    // 2. `chat.direct.diff` returns `not_allowed` -> purges ALL remaining Direct Chats via the same purge function.
    let diffNotAllowed = CompanionRPCError(code: "not_allowed", message: "Direct chat disabled")
    let globalRefusal = try #require(DirectAccessRefusal.of(diffNotAllowed, threadId: "d-proj-2"))
    #expect(globalRefusal == .allDirect)
    let purge2 = try #require(coordinator.purge(globalRefusal, pairingTicket: pairingTicket, fence: fence, persisted: &persisted))
    #expect(purge2.markdownClear == .allDirect)
    #expect(purge2.shouldFlushSnapshot == true)
    #expect(coordinator.lastEvent?.affects(threadId: "d-proj-2") == true)
    try store.save(try #require(persisted), revision: store.nextRevision(machineId: "mac-a", deviceId: "dev-1"))

    let afterNotAllowed = try #require(store.load(machineId: "mac-a", deviceId: "dev-1"))
    #expect(afterNotAllowed.directThreads.isEmpty)
    #expect(afterNotAllowed.directTails.isEmpty)
    #expect(coordinator.cachedSnapshot(for: "d-proj-2", persisted: afterNotAllowed) == nil)
}

@Test("Switching Macs mid-send prevents a late refusal from Mac A from purging Mac B caches or outbox (Wrong-Mac purge)")
func lateDirectRefusalAfterMacSwitchDoesNotPurgeActiveMac() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-wrong-mac-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(
        directory: dir,
        tombstones: CompanionPairingTombstones(),
        writeGate: CompanionThreadSnapshotWriteGate()
    )

    let now = Date(timeIntervalSince1970: 1_800_000_000)
    var fence = CompanionSessionFence()

    // 1. User is on Mac A and taps Send -> captures Mac A's pairing ticket.
    fence.enter("mac-a\u{0}dev-a")
    let macATicket = try #require(fence.ticket())

    // 2. While Mac A's send is in flight, user switches to Mac B.
    fence.enter("mac-b\u{0}dev-b")
    let macBTicket = try #require(fence.ticket())

    var coordinator = DirectChatAccessCoordinator()
    var macBSnapshot: CompanionThreadSnapshot? = CompanionThreadSnapshot(machineId: "mac-b", deviceId: "dev-b")
    let macBChat = DirectChatSummary(id: "d-b1", agent: "Codex", title: "Mac B conversation", project: "app-b", changed: 0, readOnly: false)

    let macBListTicket = coordinator.beginListRead()
    _ = coordinator.applyList([macBChat], ticket: macBListTicket, pairingTicket: macBTicket, fence: fence, at: now, persisted: &macBSnapshot)
    let macBReadTicket = coordinator.beginThreadRead()
    let macBLiveSnap = DirectSnapshot(chat: macBChat, version: "v-b1", running: false, stopping: false, earlier: false, turns: [
        DirectTurn(id: 1, agent: "Codex", prompt: "Mac B prompt", reply: "Mac B reply"),
    ])
    #expect(coordinator.recordSnapshot(macBLiveSnap, readTicket: macBReadTicket, pairingTicket: macBTicket, fence: fence, at: now, persisted: &macBSnapshot))
    try store.save(try #require(macBSnapshot), revision: store.nextRevision(machineId: "mac-b", deviceId: "dev-b"))

    var macBBook = CompanionChatBook(machineId: "mac-b", deviceId: "dev-b")
    macBBook.outbox.append(ChatOutboxEntry(key: "k-b1", threadKey: "lead", text: "Pending Mac B send", createdAt: now))
    let accessGenBefore = coordinator.accessGeneration

    // 3. Mac A's in-flight send throws `not_approver`, `not_allowed`, and `not_found`.
    // Revalidating macATicket before applying any error-side effect rejects every late refusal from Mac A!
    for code in ["not_approver", "not_allowed", "not_found"] {
        let refusal = try #require(DirectAccessRefusal.of(code: code, threadId: "d-b1"))
        let result = coordinator.purge(refusal, pairingTicket: macATicket, fence: fence, persisted: &macBSnapshot)
        #expect(result == nil)
        if result?.shouldPurgeLeadNotApprover == true {
            macBBook.forget(.notApprover, threadKeys: [])
        }
    }

    // 4. Mac B's cached list, tails, disk snapshot, read gates, and pending outbox sends are completely untouched!
    #expect(coordinator.accessGeneration == accessGenBefore)
    #expect(coordinator.directList?.map(\.id) == ["d-b1"])
    #expect(coordinator.cachedSnapshot(for: "d-b1", persisted: macBSnapshot) != nil)
    #expect(coordinator.admitsThreadRead(macBReadTicket) == true)
    #expect(macBBook.outbox.first?.state == .sending)
    let reloadedB = try #require(store.load(machineId: "mac-b", deviceId: "dev-b"))
    #expect(reloadedB.directThreads.map(\.id) == ["d-b1"])
    #expect(reloadedB.hydratedDirectSnapshot(for: "d-b1") != nil)

    // 5. Even switching back to Mac A creates a new fence generation, so the pre-switch macATicket stays rejected.
    fence.enter("mac-a\u{0}dev-a")
    #expect(fence.admits(macATicket) == false)
    #expect(coordinator.purge(.notApprover, pairingTicket: macATicket, fence: fence, persisted: &macBSnapshot) == nil)
}

@Test("CompanionSnapshot tracks inbox freshness per list so unrelated reads never advance Threads freshness (L1)")
func inboxFreshnessTrackedPerListSeparatelyFromGlobalLastUpdated() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("snap-inbox-l1-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionSnapshotStore(directory: dir, tombstones: CompanionPairingTombstones())

    let allFetchedAt = Date(timeIntervalSince1970: 1_800_000_000)
    let needsYouFetchedAt = allFetchedAt.addingTimeInterval(600)
    let directFetchedAt = allFetchedAt.addingTimeInterval(900)
    let unrelatedGlobalReadAt = allFetchedAt.addingTimeInterval(3_600)

    let emptyAll = InboxPage(rows: [], otherNeeds: [], next: nil)
    let emptyNeeds = InboxPage(rows: [], otherNeeds: [], next: nil)

    let snapshot = CompanionSnapshot(
        machineId: "mac-1",
        deviceId: "dev-1",
        savedAt: unrelatedGlobalReadAt,
        workspaceLabel: "My Mac",
        inbox: [
            WorkView.all.rawValue: emptyAll,
            WorkView.needsYou.rawValue: emptyNeeds,
        ],
        inboxSavedAt: [
            WorkView.all.rawValue: allFetchedAt,
            WorkView.needsYou.rawValue: needsYouFetchedAt,
        ]
    )
    try store.save(snapshot)

    let loaded = try #require(store.load(machineId: "mac-1", deviceId: "dev-1"))
    #expect(loaded.savedAt == unrelatedGlobalReadAt)
    #expect(loaded.updatedAt(for: .all) == allFetchedAt)
    #expect(loaded.updatedAt(for: .needsYou) == needsYouFetchedAt)
    #expect(loaded.updatedAt(for: .running) == nil)

    // Threads screen takes the older of directListSavedAt and inboxUpdatedAt(.all) — never unrelated global savedAt.
    #expect(CompanionSnapshot.threadsUpdatedAt(
        hasDirect: true,
        directListSavedAt: directFetchedAt,
        hasInbox: true,
        inboxUpdatedAt: loaded.updatedAt(for: .all)
    ) == allFetchedAt)
    #expect(CompanionSnapshot.threadsUpdatedAt(
        hasDirect: false,
        directListSavedAt: directFetchedAt,
        hasInbox: true,
        inboxUpdatedAt: loaded.updatedAt(for: .all)
    ) == allFetchedAt)
    #expect(CompanionSnapshot.threadsUpdatedAt(
        hasDirect: true,
        directListSavedAt: directFetchedAt,
        hasInbox: false,
        inboxUpdatedAt: loaded.updatedAt(for: .all)
    ) == directFetchedAt)

    // Legacy v1 snapshot without `inboxSavedAt` still decodes cleanly and falls back to `savedAt`.
    let legacy = CompanionSnapshot(
        machineId: "mac-legacy",
        deviceId: "dev-legacy",
        savedAt: allFetchedAt,
        workspaceLabel: "Legacy Mac",
        inbox: [WorkView.all.rawValue: emptyAll],
        inboxSavedAt: nil
    )
    try store.save(legacy)
    let loadedLegacy = try #require(store.load(machineId: "mac-legacy", deviceId: "dev-legacy"))
    #expect(loadedLegacy.inboxSavedAt == nil)
    #expect(loadedLegacy.updatedAt(for: .all) == allFetchedAt)
}
