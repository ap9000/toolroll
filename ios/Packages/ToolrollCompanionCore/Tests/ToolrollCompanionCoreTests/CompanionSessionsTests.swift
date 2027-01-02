import CryptoKit
import Foundation
import Testing
import struct ToolrollShared.CanvasPageDraft
@testable import ToolrollCompanionCore
@testable import ToolrollCompanionTransport

// Every async operation takes its Mac's session (a ticket) when it starts. These races hold an operation at a
// suspension point the test controls, change which Mac is on screen (or remove one), then let it finish.

/// A suspension point the test opens.
actor Gate {
    private var open = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func wait() async {
        if open { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func release() {
        open = true
        waiters.forEach { $0.resume() }
        waiters = []
    }
}

private func mac(_ id: String, machine: String, pub: UInt8) -> PairedMac {
    PairedMac(
        id: id,
        record: PairedWorkspaceRecord(
            workspaceId: "ws-\(machine)", workspaceLabel: machine, machineId: machine,
            paths: [CompanionPath(kind: .direct, url: "ws://192.168.1.20:4199/v1/direct")],
            macStaticPubBase64Url: CompanionRelayAuth.base64UrlEncode(Data(repeating: pub, count: 32)), deviceId: "d-\(machine)",
            recoveryGeneration: String(repeating: "0", count: 32), pairedAt: Date()
        ),
        label: machine, keyPrefix: "mac.\(id).", lastUsedAt: Date()
    )
}

@MainActor
private func sessions() -> MacSessions {
    MacSessions { pin in
        CompanionRelayClient(pinnedTo: pin, healthProbe: { _, _ in nil }, sleep: { try await Task.sleep(for: $0) })
    }
}

@Test("A completion that started on Mac A finds no session once B is on screen, nor after switching back to A")
@MainActor
func ticketsGoStaleAcrossSwitches() async {
    let all = sessions()
    let a = mac("aaaa", machine: "m-a", pub: 1), b = mac("bbbb", machine: "m-b", pub: 2)
    all.activate(a)
    let ticket = all.ticket()
    let gate = Gate()
    let applied = Task { @MainActor in
        await gate.wait()
        return all.current(ticket)?.id
    }
    all.activate(b)
    all.activate(a)
    await gate.release()
    #expect(await applied.value == nil)
    // A ticket taken now is current.
    #expect(all.current(all.ticket())?.id == "aaaa")
}

@Test("Removing Mac A while B is on screen retires A only: B stays on screen and current")
@MainActor
func removingAWhileBIsOnScreen() async throws {
    let all = sessions()
    let a = mac("aaaa", machine: "m-a", pub: 1), b = mac("bbbb", machine: "m-b", pub: 2)
    let sessionA = all.activate(a)
    // The removal names A when it starts, then waits for A's answer…
    let removing = sessionA.id
    let gate = Gate()
    let done = Task { @MainActor in
        await gate.wait()
        return all.retire(removing)
    }
    // …while the person switches to B.
    let sessionB = all.activate(b)
    let bTicket = all.ticket()
    await gate.release()
    #expect(await done.value === sessionA)
    #expect(sessionA.retired && !sessionB.retired)
    #expect(all.active === sessionB)
    #expect(all.current(bTicket) === sessionB)
    #expect(all.existing("aaaa") == nil)
}

@Test("A lock owed to Mac A is sent over A's own session, even while B is on screen")
@MainActor
func owedLocksGoToTheirOwnMac() async {
    let all = sessions()
    let a = mac("aaaa", machine: "m-a", pub: 1), b = mac("bbbb", machine: "m-b", pub: 2)
    let sessionA = all.activate(a)
    sessionA.lockOwed = true
    let sessionB = all.activate(b)
    var sentTo: [String] = []
    await all.payOwedLock(sessionA) { sentTo.append($0.id); return true }
    #expect(sentTo == ["aaaa"])
    // B's own first-contact lock (a new session owes one) is untouched by A's.
    #expect(!sessionA.lockOwed && sessionB.lockOwed)
    // An unknown outcome keeps it owed; a retired Mac is never sent anything.
    sessionA.lockOwed = true
    var tries = 0
    await all.payOwedLock(sessionA) { _ in tries += 1; throw CompanionConnectionError.closed }
    #expect(sessionA.lockOwed)
    #expect(tries == 1) // kept owed for the next chance, not retried in a loop
    all.retire("aaaa")
    await all.payOwedLock(sessionA) { sentTo.append($0.id); return true }
    #expect(sentTo == ["aaaa"])
}

@Test("A session made by this process owes its Mac a lock: a window a killed or crashed app left open closes at first contact; two payers send one lock")
@MainActor
func newSessionsOweALockPaidOnce() async {
    // Found by the UI journeys: after the app was killed (no leave-time lock), a fresh launch that doesn't unlock on open
    // found the Mac's approvals window still open, and an irreversible answer went through without a passkey.
    let all = sessions()
    let a = mac("aaaa", machine: "m-a", pub: 1)
    let session = all.activate(a)
    #expect(session.lockOwed)
    let gate = Gate()
    var sent = 0
    let first = Task { @MainActor in await all.payOwedLock(session) { _ in sent += 1; await gate.wait(); return true } }
    await Task.yield()
    let second = Task { @MainActor in await all.payOwedLock(session) { _ in sent += 1; return true } }
    await Task.yield()
    await gate.release()
    _ = await first.value
    _ = await second.value
    #expect(sent == 1)
    #expect(!session.lockOwed)
    // The same Mac's session is reused, not owed again.
    #expect(all.activate(a) === session && !session.lockOwed)
}

@Test("A lock owed again while one is being sent is sent again: the first answer doesn't settle the newer obligation")
@MainActor
func lockOwedAgainMidFlightIsSentAgain() async {
    // Security review: the in-flight payment cleared lockOwed for an obligation made after it started (the person left
    // the app again), and its waiter returned, so the Mac's window stayed open.
    let all = sessions()
    let session = all.activate(mac("aaaa", machine: "m-a", pub: 1))
    let gate = Gate()
    var sent = 0
    let first = Task { @MainActor in await all.payOwedLock(session) { _ in sent += 1; if sent == 1 { await gate.wait() }; return true } }
    await Task.yield()
    session.lockOwed = true // owed again while the first lock is on its way
    let second = Task { @MainActor in await all.payOwedLock(session) { _ in sent += 1; return true } }
    await Task.yield()
    #expect(session.lockOwed)
    await gate.release()
    _ = await first.value
    _ = await second.value
    #expect(sent == 2)
    #expect(!session.lockOwed)
}

@Test("Lock debt clears only on the Mac's confirmed lock: a refusal (too_many_streams), an unknown outcome or an answer that isn't ok+locked keeps it")
@MainActor
func lockDebtClearsOnlyOnConfirmedLock() async {
    // Codex NO-GO #1: every RPC error but three cleared the debt, and the answer's ok/locked was never read.
    let all = sessions()
    let session = all.activate(mac("aaaa", machine: "m-a", pub: 1))
    var settled = await all.payOwedLock(session) { _ in throw CompanionRPCError(code: CompanionRPCError.tooManyStreams, message: "busy") }
    #expect(!settled && session.lockOwed)
    settled = await all.payOwedLock(session) { _ in throw CompanionRPCError(code: "refused", message: "no") }
    #expect(!settled && session.lockOwed)
    settled = await all.payOwedLock(session) { _ in throw CompanionConnectionError.closed }
    #expect(!settled && session.lockOwed)
    settled = await all.payOwedLock(session) { _ in false } // answered, but not ok && locked
    #expect(!settled && session.lockOwed)
    #expect(!PasskeyLockResponse(ok: true, locked: false).confirmsLocked && !PasskeyLockResponse(ok: false, locked: true).confirmsLocked)
    #expect(PasskeyLockResponse(ok: true, locked: true).confirmsLocked)
    settled = await all.payOwedLock(session) { _ in true }
    #expect(settled && !session.lockOwed)
    // Nothing owed: settled without sending.
    var sent = 0
    #expect(await all.payOwedLock(session) { _ in sent += 1; return true })
    #expect(sent == 0)
}

@Test("The lock barrier retries a bounded number of times, then fails closed (window-backed acts ask for a live passkey)")
@MainActor
func lockBarrierFailsClosed() async {
    // Codex NO-GO #2: acts could ride an old window while its lock was still owed.
    let all = sessions()
    let session = all.activate(mac("aaaa", machine: "m-a", pub: 1))
    var tries = 0
    let ok = await all.settleLock(session) { _ in tries += 1; throw CompanionConnectionError.closed }
    #expect(!ok && session.lockOwed)
    #expect(tries == MacSessions.lockBarrierAttempts)
    tries = 0
    #expect(await all.settleLock(session) { _ in tries += 1; return tries == 2 })
    #expect(tries == 2 && !session.lockOwed)
}

@Test("An unlock that may have reached its Mac after the person left (background or another Mac) is locked again there, on success or error")
@MainActor
func unlockLeftMidwayRelocksTheOriginalMac() async throws {
    // Codex NO-GO #3. `owns` turns false at a chosen step; `relocked` counts relocks of the original session.
    struct Left: Error {}
    func run(leaveAfter step: String, unlockThrows: Bool = false) async -> (relocked: Int, sent: Bool, error: Error?) {
        var owns = true, relocked = 0, sent = false
        do {
            _ = try await ApprovalsUnlockFlow.run(
                stillOwns: { owns }, notOwned: Left(),
                challenge: { if step == "challenge" { owns = false }; return "c" },
                assert: { _ in if step == "assert" { owns = false }; return "a" },
                unlock: { _, _ in sent = true; if step == "unlock" { owns = false }; if unlockThrows { throw CompanionConnectionError.closed }; return "ok" },
                relock: { relocked += 1 })
            return (relocked, sent, nil)
        } catch { return (relocked, sent, error) }
    }
    var r = await run(leaveAfter: "challenge")
    #expect(!r.sent && r.relocked == 0 && r.error is Left)
    r = await run(leaveAfter: "assert")
    #expect(!r.sent && r.relocked == 0 && r.error is Left)
    r = await run(leaveAfter: "unlock")
    #expect(r.sent && r.relocked == 1 && r.error is Left)
    r = await run(leaveAfter: "unlock", unlockThrows: true)
    #expect(r.sent && r.relocked == 1)
    // Still here: the person's own unlock, nothing to relock (an error is just reported).
    r = await run(leaveAfter: "never")
    #expect(r.sent && r.relocked == 0 && r.error == nil)
    r = await run(leaveAfter: "never", unlockThrows: true)
    #expect(r.sent && r.relocked == 0 && r.error != nil)
}

@Test("A session's client is pinned to its own Mac")
@MainActor
func sessionClientsArePinned() {
    let all = sessions()
    let a = mac("aaaa", machine: "m-a", pub: 1)
    let session = all.session(for: a)
    #expect(session.client.pin == CompanionMacPin(record: a.record))
    #expect(session.scope == a.scope)
}

// MARK: - Deleted data stays deleted

private func tempDir() -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("sessions-\(UUID().uuidString)", isDirectory: true)
    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

@Test("A snapshot save still under way when its Mac is removed never recreates the deleted snapshot")
func lateSnapshotSaveIsDropped() async throws {
    let store = CompanionSnapshotStore(directory: tempDir(), tombstones: CompanionPairingTombstones())
    let snapshot = CompanionSnapshot(machineId: "m-a", deviceId: "d-a", savedAt: Date(), workspaceLabel: "A")
    try store.save(snapshot)
    let gate = Gate()
    let late = Task.detached {
        await gate.wait()
        try? store.save(snapshot)
    }
    store.delete(machineId: "m-a", deviceId: "d-a")
    await gate.release()
    await late.value
    #expect(store.load(machineId: "m-a", deviceId: "d-a") == nil)
    // Another Mac's saves still land.
    try store.save(CompanionSnapshot(machineId: "m-b", deviceId: "d-b", savedAt: Date(), workspaceLabel: "B"))
    #expect(store.load(machineId: "m-b", deviceId: "d-b") != nil)
}

@Test("A chat book flushed after its Mac was removed (drafts) never comes back")
@MainActor func lateChatBookSaveIsDropped() throws {
    let store = CompanionChatBookStore(directory: tempDir(), tombstones: CompanionPairingTombstones())
    var book = CompanionChatBook(machineId: "m-a", deviceId: "d-a")
    let pages = store.pageDrafts(scope: "m-a\u{0}d-a")
    let other = store.pageDrafts(scope: "m-b\u{0}d-b")
    let draft = CanvasPageDraft(edit: .init(project: "shop", owner: "one", slug: "notes",
                                             title: "Summary", body: "Private", expectedDigest: "base"))
    try pages.save(draft)
    #expect(other.load(owner: "one", project: "shop", slug: "notes") == nil)
    try other.save(draft)
    book.setDraft("a draft for A", for: "lead")
    try store.save(book)
    store.delete(machineId: "m-a", deviceId: "d-a")
    try store.save(book)
    #expect(store.load(machineId: "m-a", deviceId: "d-a").drafts.isEmpty)
    #expect(throws: Error.self) { try pages.save(draft) }
    let restarted = CompanionChatBookStore(directory: store.directory, tombstones: CompanionPairingTombstones())
    #expect(restarted.pageDrafts(scope: "m-a\u{0}d-a").load(owner: "one", project: "shop", slug: "notes") == nil)
    #expect(other.load(owner: "one", project: "shop", slug: "notes") == draft)
}

@Test("Canvas images an older build kept at the top of the cache are deleted before any pairing's folder is used")
func legacyCanvasImagesArePurged() throws {
    let dir = tempDir()
    try Data([1, 2, 3]).write(to: dir.appendingPathComponent("img-0123456789abcdef"))
    let first = CanvasImageCache(directory: dir)
    let png = CanvasImageData(key: "k1", data: Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] + Array(repeating: 0, count: 32)))
    #expect(first.save(png, scope: "m-b\u{0}d-b", project: "p", kind: .thumb, ticket: first.ticket()))
    #expect(!FileManager.default.fileExists(atPath: dir.appendingPathComponent("img-0123456789abcdef").path))
    // A relaunch keeps the scoped image.
    let second = CanvasImageCache(directory: dir)
    #expect(second.load(scope: "m-b\u{0}d-b", project: "p", key: "k1", kind: .thumb) != nil)
}

// MARK: - Promoting a background connection

@Test("A connection made for a background read keeps its verified hello, so the Mac can come on screen without dialing again")
func liveSessionCarriesTheVerifiedHello() async throws {
    let h = try Harness()
    h.box.answer("192.168.1.20", machineId: "m-1")
    let result = try await h.connectResult(paths: [directLAN])
    #expect(await h.client.liveSession == result)
    #expect(await h.client.liveSession?.hello.deviceId == "dev-1")
    await h.client.disconnect()
    #expect(await h.client.liveSession == nil)
}

// MARK: - Dropped files

@Test("Dropped files: room is reserved before reading; only bounded regular files are read; legacy copies are swept")
func droppedFilesAreBoundedAndLeaveNothing() throws {
    #expect(ChatDrops.plan(photos: 6, files: 5, photoRoom: 4, fileRoom: 3) == .init(photos: 4, files: 3, refused: 4))
    #expect(ChatDrops.plan(photos: 1, files: 1, photoRoom: 0, fileRoom: 0) == .init(photos: 0, files: 0, refused: 2))

    let dir = tempDir()
    let file = dir.appendingPathComponent("notes.md")
    try Data("# hi".utf8).write(to: file)
    #expect(try ChatDrops.read(file, limit: 1024) == Data("# hi".utf8))
    // A link to a file is refused, even to a readable one.
    let link = dir.appendingPathComponent("link.md")
    try FileManager.default.createSymbolicLink(at: link, withDestinationURL: file)
    #expect(throws: ChatPrepError.unreadable) { _ = try ChatDrops.read(link, limit: 1024) }
    // A folder, and a file past the bound (refused before reading).
    #expect(throws: ChatPrepError.unreadable) { _ = try ChatDrops.read(dir, limit: 1024) }
    let big = dir.appendingPathComponent("big.log")
    try Data(count: 4096).write(to: big)
    #expect(throws: (any Error).self) { _ = try ChatDrops.read(big, limit: 1024) }

    let tmp = tempDir()
    let legacy = tmp.appendingPathComponent("ComposerDrops/abc", isDirectory: true)
    try FileManager.default.createDirectory(at: legacy, withIntermediateDirectories: true)
    try Data("x".utf8).write(to: legacy.appendingPathComponent("f.txt"))
    ChatDrops.sweepLegacyCopies(in: tmp)
    #expect(!FileManager.default.fileExists(atPath: tmp.appendingPathComponent("ComposerDrops").path))
}

@Test("A drop accepted on one conversation is refused if the book changed before its bytes arrived")
func staleDropIsRefused() async {
    var fence = CompanionSessionFence()
    fence.enter("m-a\u{0}d-a")
    let ticket = fence.ticket()
    let gate = Gate()
    let arrived = Task {
        await gate.wait()
        return ticket
    }
    fence.enter("m-b\u{0}d-b")
    await gate.release()
    #expect(!fence.admits(await arrived.value))
    fence.enter("m-a\u{0}d-a")
    #expect(!fence.admits(ticket))
    #expect(fence.admits(fence.ticket()))
}

@Test("Task-control and card keys are per Mac: a key kept for a retry on A is never A's key on B")
@MainActor
func workKeysArePerMac() {
    let all = sessions()
    let a = all.activate(mac("aaaa", machine: "m-a", pub: 1))
    let b = all.session(for: mac("bbbb", machine: "m-b", pub: 2))
    let action = WorkAction.cardConfirm(card: 7)
    let keyA = a.workKeys.key(for: action)
    #expect(a.workKeys.key(for: action) == keyA)
    #expect(b.workKeys.key(for: action) != keyA)
    #expect(a.workKeys !== b.workKeys)
}

@Test("Foreground reconnect inspects actual client socket state even when UI still reports .connected (M1)")
func foregroundReconnectUsesActualClientConnectionState() {
    // Socket closed during 120s background grace while app state still reports .connected -> must reset and reconnect.
    #expect(
        CompanionForegroundReconnectDecision.decide(clientConnected: false, appReportsConnected: true)
            == .reconnect(resetConnectedState: true)
    )
    // Socket closed while app already shows .connecting/.unreachable -> reconnect without flipping offline UI.
    #expect(
        CompanionForegroundReconnectDecision.decide(clientConnected: false, appReportsConnected: false)
            == .reconnect(resetConnectedState: false)
    )
    // Socket still open within grace period -> checkAlive.
    #expect(
        CompanionForegroundReconnectDecision.decide(clientConnected: true, appReportsConnected: true)
            == .checkAlive
    )
    // Background glance already connected the socket while UI is not .connected -> promote it.
    #expect(
        CompanionForegroundReconnectDecision.decide(clientConnected: true, appReportsConnected: false)
            == .promoteConnected
    )
}

@Test("Switching Macs across a liveSession suspension rejects promoting the previous Mac's session (M2)")
@MainActor
func macSwitchDuringPromotionRejectsPreviousSession() async throws {
    let all = sessions()
    let macA = mac("aaaa", machine: "m-a", pub: 1)
    let macB = mac("bbbb", machine: "m-b", pub: 2)
    let sessionA = all.activate(macA)
    let ticketA = all.ticket()
    let liveA = CompanionConnectResult(
        hello: DeviceHello(
            workspaceId: macA.record.workspaceId,
            workspaceLabel: "Mac A",
            deviceId: macA.record.deviceId,
            features: ["chat.direct.v1"]
        ),
        path: hostedRelay,
        record: macA.record
    )

    // Before switching Macs, promotion is valid.
    #expect(all.canPromote(
        ticket: ticketA,
        session: sessionA,
        live: liveA,
        expectedRecord: macA.record,
        currentRecord: macA.record,
        storedRecord: macA.record,
        startedEpoch: 1,
        currentEpoch: 1,
        startedConnectEpoch: 1,
        currentConnectEpoch: 1
    ))

    // Simulate suspension while awaiting sessionA.client.liveSession during which user switches to Mac B.
    let gate = Gate()
    let resumed = Task { @MainActor in
        await gate.wait()
        return all.canPromote(
            ticket: ticketA,
            session: sessionA,
            live: liveA,
            expectedRecord: macA.record,
            currentRecord: macB.record,
            storedRecord: macA.record,
            startedEpoch: 1,
            currentEpoch: 2,
            startedConnectEpoch: 1,
            currentConnectEpoch: 1
        )
    }
    _ = all.activate(macB)
    await gate.release()
    #expect(await resumed.value == false)

    // Even if user switches back to Mac A, the earlier ticketA generation is still refused.
    _ = all.activate(macA)
    #expect(!all.canPromote(
        ticket: ticketA,
        session: sessionA,
        live: liveA,
        expectedRecord: macA.record,
        currentRecord: macA.record,
        storedRecord: macA.record,
        startedEpoch: 1,
        currentEpoch: 1,
        startedConnectEpoch: 1,
        currentConnectEpoch: 1
    ))

    // A mismatched live record pin (e.g. Mac B's record passed to session A) is also refused.
    let freshTicketA = all.ticket()
    let mismatchedLive = CompanionConnectResult(hello: liveA.hello, path: hostedRelay, record: macB.record)
    #expect(!all.canPromote(
        ticket: freshTicketA,
        session: sessionA,
        live: mismatchedLive,
        expectedRecord: macA.record,
        currentRecord: macA.record,
        storedRecord: macA.record,
        startedEpoch: 1,
        currentEpoch: 1,
        startedConnectEpoch: 1,
        currentConnectEpoch: 1
    ))
}

@Test("Ten phone changes share one prompt, a release needs its own, and Always ask relocks")
@MainActor
func phoneSessionJourney() async throws {
    var gate = PhoneWriteGate(), open = false, prompts = 0
    let signature = WebAuthnAssertion(credentialId: "test", clientDataJSON: "test", authenticatorData: "test", signature: "test", userHandle: "test")
    func change(_ verb: String, ask: Bool = false) async throws -> WebAuthnAssertion {
        try #require(gate.begin() == true)
        defer { if gate.finish(asked: ask, alwaysAsk: ask, cancelled: false) { open = false } }
        return try await PhoneWriteGate.proof(eligible: verb != "release", alwaysAsk: ask, minutes: 60, unlocked: open,
            unlock: {
                try await ApprovalsUnlockFlow.run(stillOwns: { true }, notOwned: CancellationError(),
                    challenge: { "unlock" }, assert: { _ in prompts += 1; return signature },
                    unlock: { _, _ in open = true }, relock: { open = false })
            }, live: { prompts += 1; return signature })
    }
    for verb in ["policy.models", "flow.choose", "lead", "unhold", "terminal.access", "terminal.control"] {
        let proof = try await change(verb)
        #expect(proof == .session)
        #expect(try JSONDecoder().decode([String: Bool].self, from: JSONEncoder().encode(proof)) == ["useFreshSession": true])
    }
    let source = DemoCompanionSource(latency: .zero), keys = ApprovalKeyLedger()
    for intent in [ApprovalIntent.approve(task: "api", digest: "scope"),
                   .accept(task: "api", runId: 3, receiptDigest: "result", note: nil, publish: false)] {
        let result = try await ApprovalRunner.run(intent, source: source, keys: keys, alwaysAsk: false) { challenge in
            try await change(challenge.verb)
        }
        #expect(!result.usedPasskey)
    }
    for request in [FinishRequest.openPullRequest(task: "api", runId: 4, receiptDigest: "revision"),
                    .ship(task: "api", runId: 4, anyway: false)] {
        let challenge = try await source.finishChallenge(request)
        let review = try PreparedFinish.make(request, challenge: challenge)
        let result = try await ApprovalRunner.runPrepared(review, source: source, keys: keys) { confirmed in
            #expect(confirmed == challenge)
            return try await change(confirmed.verb)
        }
        switch result {
        case .accepted(let response, let used): #expect(response.published == true && !used)
        case .shipped(let response, let number): #expect(response.shipped && number == 42)
        default: Issue.record("Unexpected finish")
        }
    }
    #expect(prompts == 1)
    #expect(try await change("release") == signature)
    #expect(prompts == 2)
    #expect(try await change("lead", ask: true) == signature)
    #expect(!open && prompts == 3)
}

@Test("A second prompt or write cannot replace the first")
func phoneSessionConcurrentWrite() {
    var gate = PhoneWriteGate()
    #expect(gate.begin() == true)
    #expect(gate.begin() == false)
    #expect(gate.busy)
    #expect(gate.finish(asked: false, alwaysAsk: true, cancelled: false) == true)
    #expect(gate.begin() == true)
    #expect(gate.finish(asked: true, alwaysAsk: false, cancelled: false) == true)
}

@Test("Cancelling or switching on Always ask during unlock locks the same Mac")
@MainActor
func phoneSessionCancelledUnlock() async {
    for cancel in [true, false] {
        let task = Task { @MainActor in
            var owns = true, locked = false
            do {
                try await ApprovalsUnlockFlow.run(stillOwns: { owns }, notOwned: CancellationError(),
                    challenge: { "unlock" }, assert: { _ in "signed" }, unlock: { _, _ in
                        if cancel { withUnsafeCurrentTask { $0?.cancel() } } else { owns = false }
                    }, relock: { locked = true })
                Issue.record("Accepted a cancelled unlock")
            } catch { #expect(locked) }
        }
        await task.value
    }
}
