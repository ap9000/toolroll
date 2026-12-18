import Foundation
import Testing
@testable import ToolrollCompanionCore

@Test("CompanionThreadSnapshot persists bounded thread lists and message tails and isolates pairings")
func threadSnapshotRoundTripAndIsolation() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let tombstones = CompanionPairingTombstones()
    let store = CompanionThreadSnapshotStore(directory: dir, tombstones: tombstones)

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
        DirectTurn(id: n, agent: "Claude", prompt: "Prompt \(n)", reply: "Reply \(n)", status: "completed")
    }
    let liveDirect = DirectSnapshot(
        chat: summaries[0],
        version: "v-live-99",
        running: true,
        stopping: false,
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

    let hydratedLead = try #require(loaded.hydratedLeadChat(for: "task:t-8"))
    #expect(hydratedLead.chat.messages.count == CompanionThreadSnapshot.maxMessagesPerTail)
    #expect(hydratedLead.chat.busy == false)

    let hydratedDirect = try #require(loaded.hydratedDirectSnapshot(for: "d-1"))
    #expect(hydratedDirect.snapshot.version.isEmpty)
    #expect(hydratedDirect.snapshot.running == false)
    #expect(hydratedDirect.snapshot.turns.count == CompanionThreadSnapshot.maxMessagesPerTail)
    #expect(hydratedDirect.snapshot.turns.first?.id == 11)
    #expect(hydratedDirect.snapshot.earlier == true)
}

@Test("CompanionThreadSnapshot strips secrets and tokens before persisting to disk")
func threadSnapshotRedactsSecretsAndTokens() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-secret-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(directory: dir, tombstones: CompanionPairingTombstones())

    let secrets = [
        "ghp_abcdefghijklmnopqrstuvwxyz1234567890",
        "sk-ant-api03-abcdefghijklmnopqrstuvwxyz123456",
        "AKIAIOSFODNN7EXAMPLE",
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
        "Bearer supersecretrelaytoken0123456789abcdef",
        "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----",
    ]

    var snapshot = CompanionThreadSnapshot(machineId: "mac-sec", deviceId: "dev-sec")
    let now = Date()
    let summary = DirectChatSummary(
        id: "d-sec",
        agent: "Claude",
        title: "Use token \(secrets[0])",
        project: "toolroll",
        changed: 0,
        readOnly: false,
        live: ThreadLive(state: "failed", activity: "Auth \(secrets[4])", problem: "Bad key \(secrets[2])")
    )
    snapshot.updateDirectThreads([summary], at: now)

    let leadMessages = secrets.enumerated().map { idx, secret in
        PhoneChatMessage(id: idx + 1, role: idx % 2 == 0 ? .operatorRole : .assistant, text: "Check \(secret) now", createdAt: "2026-12-17T10:00:00Z")
    }
    let leadChat = PhoneChat(
        key: "lead",
        thread: PhoneChatThreadInfo(kind: "lead", title: "Lead"),
        leadName: "Lead",
        canSend: true,
        busy: false,
        earlier: false,
        messages: leadMessages
    )
    snapshot.updateLeadTail(from: leadChat, for: "lead", title: "Lead", at: now)

    let directTurns = [
        DirectTurn(id: 1, agent: "Claude", prompt: "Here is \(secrets[1])", reply: "Saw \(secrets[3]) and \(secrets[5])", status: "completed"),
    ]
    snapshot.updateDirectTail(from: DirectSnapshot(chat: summary, version: "v1", running: false, stopping: false, earlier: false, turns: directTurns), at: now)

    try store.save(snapshot)

    let rawPath = dir.appendingPathComponent(CompanionThreadSnapshotStore.fileName(machineId: "mac-sec", deviceId: "dev-sec"))
    let rawText = try String(contentsOf: rawPath, encoding: .utf8)
    for secret in secrets {
        #expect(!rawText.contains(secret))
    }
    let loaded = try #require(store.load(machineId: "mac-sec", deviceId: "dev-sec"))
    #expect(loaded.directThreads.first?.title == CompanionSecretRedactor.mask)
    #expect(loaded.directThreads.first?.activity == CompanionSecretRedactor.mask)
    #expect(loaded.directThreads.first?.problem == CompanionSecretRedactor.mask)
    for msg in loaded.leadTails["lead"]?.messages ?? [] {
        #expect(msg.text == CompanionSecretRedactor.mask)
    }
    #expect(loaded.directTails["d-sec"]?.turns.first?.prompt == CompanionSecretRedactor.mask)
    #expect(loaded.directTails["d-sec"]?.turns.first?.reply == CompanionSecretRedactor.mask)
}

@Test("Sign-out tombstones the pairing so late saves cannot resurrect cleared thread snapshots")
func threadSnapshotClearedOnSignOutAndTombstoned() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-signout-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let tombstones = CompanionPairingTombstones()
    let store = CompanionThreadSnapshotStore(directory: dir, tombstones: tombstones)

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

@Test("Access refusals purge refused lead and direct threads from the snapshot")
func threadSnapshotAccessRefusals() {
    var snapshot = CompanionThreadSnapshot(machineId: "mac-1", deviceId: "dev-1")
    let now = Date()
    let summaryA = DirectChatSummary(id: "d-a", agent: "Claude", title: "A", project: "p", changed: 0, readOnly: false)
    let summaryB = DirectChatSummary(id: "d-b", agent: "Codex", title: "B", project: "p", changed: 0, readOnly: false)
    snapshot.updateDirectThreads([summaryA, summaryB], at: now)
    snapshot.updateDirectTail(from: DirectSnapshot(chat: summaryA, version: "1", running: false, stopping: false, earlier: false, turns: []), at: now)
    snapshot.updateDirectTail(from: DirectSnapshot(chat: summaryB, version: "1", running: false, stopping: false, earlier: false, turns: []), at: now)

    let chat1 = PhoneChat(key: "lead", thread: PhoneChatThreadInfo(kind: "lead", title: "Lead"), leadName: "Lead", canSend: true, busy: false, earlier: false, messages: [])
    let chat2 = PhoneChat(key: "task:t-1", thread: PhoneChatThreadInfo(kind: "task", task: "t-1", title: "Task 1"), leadName: "Lead", canSend: true, busy: false, earlier: false, messages: [])
    snapshot.updateLeadTail(from: chat1, for: "lead", title: "Lead", at: now)
    snapshot.updateLeadTail(from: chat2, for: "task:t-1", title: "Task 1", at: now)

    snapshot.forget(.thread, threadKeys: ["task:t-1"])
    #expect(snapshot.leadTails["task:t-1"] == nil)
    #expect(snapshot.leadTails["lead"] != nil)

    snapshot.forgetDirect(id: "d-a")
    #expect(snapshot.directThreads.map(\.id) == ["d-b"])
    #expect(snapshot.directTails["d-a"] == nil)
    #expect(snapshot.directTails["d-b"] != nil)

    snapshot.forget(.notApprover, threadKeys: [])
    #expect(snapshot.directThreads.isEmpty)
    #expect(snapshot.leadTails.isEmpty)
    #expect(snapshot.directTails.isEmpty)
}

@Test("Cold-open snapshot load and hydration paints 40 threads and 18 message tails in low milliseconds")
func threadSnapshotColdOpenPerformance() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("thread-snap-perf-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionThreadSnapshotStore(directory: dir, tombstones: CompanionPairingTombstones())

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
