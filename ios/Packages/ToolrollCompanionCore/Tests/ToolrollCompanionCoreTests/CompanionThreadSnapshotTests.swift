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

@Test("CompanionThreadSnapshot redacts broad credentials and persists only minimum fields in serialized JSON (H3)")
func threadSnapshotRedactsCredentialsAndPersistsMinimumFields() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-secret-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(
        directory: dir,
        tombstones: CompanionPairingTombstones(),
        writeGate: CompanionThreadSnapshotWriteGate()
    )

    let secretSamples: [(name: String, text: String, canary: String)] = [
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

    let half = secretSamples.count / 2
    let leadMessages1 = secretSamples[..<half].enumerated().map { idx, sample in
        PhoneChatMessage(id: idx + 1, role: idx % 2 == 0 ? .operatorRole : .assistant, text: "Debug \(sample.text)", createdAt: "2026-12-17T10:00:00Z")
    } + [
        PhoneChatMessage(id: 901, role: .assistant, text: "Basic setup is complete and Basic SwiftUI navigation works.", createdAt: "2026-12-17T10:01:00Z"),
        PhoneChatMessage(id: 902, role: .operatorRole, text: "Reset password flow and updated token refresh retry logic.", createdAt: "2026-12-17T10:02:00Z"),
    ]
    let leadMessages2 = secretSamples[half...].enumerated().map { idx, sample in
        PhoneChatMessage(id: idx + 101, role: idx % 2 == 0 ? .operatorRole : .assistant, text: "Debug \(sample.text)", createdAt: "2026-12-17T10:00:00Z")
    }
    let leadChat1 = PhoneChat(
        key: "lead",
        thread: PhoneChatThreadInfo(kind: "lead", title: "Lead"),
        leadName: "Lead",
        canSend: true,
        busy: false,
        earlier: false,
        messages: leadMessages1
    )
    let leadChat2 = PhoneChat(
        key: "task:t-sec",
        thread: PhoneChatThreadInfo(kind: "task", task: "t-sec", title: "Security Check"),
        leadName: "Lead",
        canSend: true,
        busy: false,
        earlier: false,
        messages: leadMessages2
    )
    snapshot.updateLeadTail(from: leadChat1, for: "lead", title: "Lead", at: now)
    snapshot.updateLeadTail(from: leadChat2, for: "task:t-sec", title: "Security Check", at: now)
    #expect(snapshot.leadTails["lead"]?.messages.count == leadMessages1.count)
    #expect(snapshot.leadTails["task:t-sec"]?.messages.count == leadMessages2.count)

    let directTurns = [
        DirectTurn(
            id: 1,
            agent: "Claude",
            origin: "From Lead",
            receipt: "used",
            prompt: "Header Authorization: Basic dXNlcjpwYXNzMTIz",
            reply: "Found access_token=canaryAccessToken1122 in logs",
            status: "completed"
        ),
        DirectTurn(
            id: 2,
            agent: "Claude",
            origin: "You",
            receipt: "used",
            prompt: "Basic setup check",
            reply: "Verified DirectChatView.swift compiles cleanly.",
            status: "completed"
        ),
    ]
    snapshot.updateDirectTail(from: DirectSnapshot(chat: summary, version: "v1", running: false, stopping: false, earlier: false, turns: directTurns), at: now)

    try store.save(snapshot)

    let rawPath = dir.appendingPathComponent(CompanionThreadSnapshotStore.fileName(machineId: "mac-sec", deviceId: "dev-sec"))
    let rawData = try Data(contentsOf: rawPath)
    let rawText = String(decoding: rawData, as: UTF8.self)

    // 1. No credential canary may appear anywhere in the serialized JSON.
    for sample in secretSamples {
        #expect(!rawText.contains(sample.canary), "\(sample.name) leaked into serialized snapshot JSON")
    }

    // 2. Inspect serialized JSON structure to verify only minimum fields are persisted.
    let json = try #require(try JSONSerialization.jsonObject(with: rawData) as? [String: Any])
    let serializedThreads = try #require(json["directThreads"] as? [[String: Any]])
    let firstThread = try #require(serializedThreads.first)
    #expect(firstThread["changed"] == nil)
    #expect(firstThread["activity"] == nil)
    #expect(firstThread["problem"] == nil)
    #expect(firstThread["title"] as? String == CompanionSecretRedactor.mask)

    let serializedDirectTails = try #require(json["directTails"] as? [String: [String: Any]])
    let serializedTurns = try #require(serializedDirectTails["d-sec"]?["turns"] as? [[String: Any]])
    let firstTurn = try #require(serializedTurns.first)
    #expect(firstTurn["origin"] == nil)
    #expect(firstTurn["receipt"] == nil)
    #expect(firstTurn["status"] == nil)
    #expect(firstTurn["prompt"] as? String == CompanionSecretRedactor.mask)
    #expect(firstTurn["reply"] as? String == CompanionSecretRedactor.mask)

    // 3. Benign prose still passes through intact.
    let loaded = try #require(store.load(machineId: "mac-sec", deviceId: "dev-sec"))
    let benignLead1 = loaded.leadTails["lead"]?.messages.first { $0.id == 901 }
    let benignLead2 = loaded.leadTails["lead"]?.messages.first { $0.id == 902 }
    #expect(benignLead1?.text == "Basic setup is complete and Basic SwiftUI navigation works.")
    #expect(benignLead2?.text == "Reset password flow and updated token refresh retry logic.")
    #expect(loaded.directTails["d-sec"]?.turns.last?.reply == "Verified DirectChatView.swift compiles cleanly.")

    // 4. Defense in depth: even a directly constructed unredacted snapshot is scrubbed inside store.save().
    let rawUnredacted = CompanionThreadSnapshot(
        machineId: "mac-sec",
        deviceId: "dev-sec",
        savedAt: now,
        directTails: [
            "d-raw": CompanionThreadSnapshot.DirectThreadTail(
                id: "d-raw",
                title: "Raw",
                agent: "Claude",
                project: "toolroll",
                readOnly: false,
                savedAt: now,
                earlier: false,
                turns: [
                    CompanionThreadSnapshot.DirectTurnTail(
                        id: 1,
                        agent: "Claude",
                        prompt: "Authorization: Basic dXNlcjpwYXNzMTIz",
                        reply: "password=canaryDirectStructBypass"
                    ),
                ]
            ),
        ]
    )
    try store.save(rawUnredacted)
    let rawTextAfter = try String(contentsOf: rawPath, encoding: .utf8)
    #expect(!rawTextAfter.contains("dXNlcjpwYXNzMTIz"))
    #expect(!rawTextAfter.contains("canaryDirectStructBypass"))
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
