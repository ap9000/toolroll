import CryptoKit
import Foundation
import Security
import Testing
@testable import ToolrollCompanionCore
@testable import ToolrollCompanionTransport

// Several Macs on one iPhone: the one-Mac layout migrates automatically and losslessly; each Mac's keys, data and
// connection are its own; removing one leaves the others whole; nothing addressed to one Mac reaches another.

// MARK: - Fakes

final class MemorySettings: CompanionSettingsStore {
    var values: [String: Any] = [:]
    /// The layout file beside these settings (a relaunch reads the same one).
    lazy var layout = MemoryLayout(self)
    /// Simulates the app dying: after this many writes, further writes are lost.
    var writesLeft = Int.max
    func data(forKey key: String) -> Data? { values[key] as? Data }
    func string(forKey key: String) -> String? { values[key] as? String }
    func set(_ value: Any?, forKey key: String) {
        guard writesLeft > 0 else { return }
        writesLeft -= 1
        values[key] = value
    }
    func removeObject(forKey key: String) {
        guard writesLeft > 0 else { return }
        writesLeft -= 1
        values[key] = nil
    }
}

/// The layout file in memory; its writes count against the same simulated crash as the settings'.
final class MemoryLayout: CompanionLayoutStorage {
    let settings: MemorySettings
    var stored: CompanionLayoutRead = .absent
    var writeCount = 0
    init(_ settings: MemorySettings) { self.settings = settings }
    func read() -> CompanionLayoutRead { stored }
    func write(_ data: Data) throws {
        guard settings.writesLeft > 0 else { return }
        settings.writesLeft -= 1
        writeCount += 1
        stored = .data(data)
    }
}

final class MemorySecrets: CompanionSecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: Data] = [:]
    /// Accounts whose save fails (to test all-or-none writes).
    var failing: Set<String> = []
    /// Per-account OSStatus failure override for reads (to test transient keychain unavailability).
    var readFailures: [String: OSStatus] = [:]
    private var sawMainThreadRead = false
    var accounts: Set<String> { lock.withLock { Set(items.keys) } }
    var readOnMainThread: Bool { lock.withLock { sawMainThreadRead } }

    func save(_ data: Data, account: String) throws {
        if lock.withLock({ failing.contains(account) }) { throw NSError(domain: NSOSStatusErrorDomain, code: -25299) }
        lock.withLock { items[account] = data }
    }

    func read(account: String) -> CompanionKeychain.ItemRead {
        let onMain = Thread.isMainThread
        return lock.withLock {
            if onMain { sawMainThreadRead = true }
            if let status = readFailures[account] { return .failure(.init(status)) }
            return items[account].map { .success($0) } ?? .failure(.init(errSecItemNotFound))
        }
    }

    func delete(account: String) { _ = lock.withLock { items.removeValue(forKey: account) } }
}

private func record(ws: String = "ws-1", machine: String = "m-1", device: String = "dev-1", label: String = "Studio Mac",
                    pub: Data = Data(repeating: 7, count: 32)) -> PairedWorkspaceRecord {
    PairedWorkspaceRecord(
        workspaceId: ws, workspaceLabel: label, machineId: machine,
        paths: [CompanionPath(kind: .direct, url: "ws://192.168.1.20:4199/v1/direct")],
        macStaticPubBase64Url: CompanionRelayAuth.base64UrlEncode(pub), deviceId: device,
        recoveryGeneration: String(repeating: "0", count: 32), pairedAt: Date(timeIntervalSince1970: 1_800_000_000)
    )
}

private func keys(_ record: PairedWorkspaceRecord, _ seed: UInt8) -> CompanionPairingKeys {
    CompanionPairingKeys(
        record: record, devicePsk: Data(repeating: seed, count: 32), phoneNoisePriv: Data(repeating: seed &+ 1, count: 32),
        deviceRelayPriv: Data(repeating: seed &+ 2, count: 32)
    )
}

@MainActor
private func counterIds() -> () -> String {
    var n = 0
    return { n += 1; return String(format: "%016x", n) }
}

/// Writes the one-Mac layout exactly as builds before multi-Mac did.
private func writeLegacy(_ settings: MemorySettings, _ secrets: MemorySecrets, record: PairedWorkspaceRecord, label: String?) throws {
    settings.set(try JSONEncoder().encode(record), forKey: "paired.workspace.record.v1")
    if let label { settings.set(label, forKey: "paired.workspace.label.v1") }
    try secrets.save(Data(repeating: 1, count: 32), account: "device.psk")
    try secrets.save(Data(repeating: 2, count: 32), account: "phone.noise.priv")
    try secrets.save(Data(repeating: 3, count: 32), account: "device.relay.priv")
}

// MARK: - Migration

@Test("The one-Mac pairing migrates automatically and losslessly: same record, label, keys, active; old settings gone")
@MainActor
func migratesOneMacLayout() throws {
    let settings = MemorySettings(), secrets = MemorySecrets()
    let old = record()
    try writeLegacy(settings, secrets, record: old, label: "Renamed Mac")
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
    guard case .migrated(let mac) = store.migrateIfNeeded() else { Issue.record("not migrated"); return }
    #expect(store.macs == [mac])
    #expect(store.activeId == mac.id)
    #expect(mac.record == old)
    #expect(mac.displayLabel == "Renamed Mac")
    // The keys are the very items the old layout wrote: nothing copied, moved or deleted.
    #expect(store.keys(for: mac.id) == .present([Data(repeating: 1, count: 32), Data(repeating: 2, count: 32), Data(repeating: 3, count: 32)]))
    #expect(secrets.accounts == ["device.psk", "phone.noise.priv", "device.relay.priv"])
    #expect(settings.data(forKey: "paired.workspace.record.v1") == nil)
    #expect(settings.string(forKey: "paired.workspace.label.v1") == nil)
    // A fresh launch reads the same thing back, and migrating again does nothing.
    let again = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
    #expect(again.migrateIfNeeded() == .none)
    #expect(again.layout == store.layout)
    #expect(again.keys(for: mac.id) == store.keys(for: mac.id))
}

@Test("Migration survives the app dying after any step: the next launch ends with the same migrated pairing, nothing lost")
@MainActor
func migrationIsCrashSafeAtEveryStep() throws {
    let old = record()
    // Writes during a migration: the layout file (with its receipt), then removing the old record and label.
    for crashAfter in 0...3 {
        let settings = MemorySettings(), secrets = MemorySecrets()
        try writeLegacy(settings, secrets, record: old, label: "Renamed Mac")
        settings.writesLeft = crashAfter
        _ = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds()).migrateIfNeeded()
        settings.writesLeft = .max
        // Whatever was written, the old record is still there or the new layout holds it.
        #expect(settings.data(forKey: "paired.workspace.record.v1") != nil || settings.layout.stored != .absent, "after \(crashAfter)")
        let relaunch = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
        relaunch.migrateIfNeeded()
        #expect(relaunch.macs.count == 1, "after \(crashAfter)")
        let mac = try #require(relaunch.macs.first)
        #expect(mac.record == old && mac.displayLabel == "Renamed Mac" && mac.keyPrefix.isEmpty && relaunch.activeId == mac.id, "after \(crashAfter)")
        #expect(relaunch.keys(for: mac.id) == .present([Data(repeating: 1, count: 32), Data(repeating: 2, count: 32), Data(repeating: 3, count: 32)]))
        for key in ["paired.workspace.record.v1", "paired.workspace.label.v1"] {
            #expect(settings.values[key] == nil, "\(key) after \(crashAfter)")
        }
    }
}

@Test("An old record the new layout doesn't hold (never migrated) is never deleted, even after pairing another Mac")
@MainActor
func unmigratedLegacyRecordIsKept() throws {
    let settings = MemorySettings(), secrets = MemorySecrets()
    settings.set(Data("{not a record".utf8), forKey: "paired.workspace.record.v1")
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
    #expect(store.migrateIfNeeded() == .none)
    try store.add(keys(record(machine: "m-b", pub: Data(repeating: 0xB, count: 32)), 20))
    // Next launch: a valid layout now exists beside the unreadable old record.
    let relaunch = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
    #expect(relaunch.migrateIfNeeded() == .none)
    #expect(settings.data(forKey: "paired.workspace.record.v1") == Data("{not a record".utf8))
    // A readable old record that isn't the migrated slot's is kept too.
    settings.set(try JSONEncoder().encode(record(machine: "m-other")), forKey: "paired.workspace.record.v1")
    #expect(CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets).migrateIfNeeded() == .none)
    #expect(settings.data(forKey: "paired.workspace.record.v1") != nil)
}

@Test("Saved pairings that can't be read (damaged, or from a newer build) are never replaced: every write refuses")
@MainActor
func unreadableLayoutIsNeverOverwritten() throws {
    for raw in [Data("{garbage".utf8), Data(#"{"v":3,"macs":[],"active":null}"#.utf8)] {
        let settings = MemorySettings(), secrets = MemorySecrets()
        settings.layout.stored = .data(raw)
        try writeLegacy(settings, secrets, record: record(), label: nil)
        let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
        #expect(store.unreadable && store.macs.isEmpty)
        #expect(store.migrateIfNeeded() == .unreadableLayout)
        #expect(throws: CompanionPairingStoreError.layoutUnreadable) { try store.add(keys(record(machine: "m-b"), 9)) }
        store.setActive(nil)
        #expect(store.remove("anything") == nil)
        #expect(settings.layout.stored == .data(raw))
        #expect(settings.data(forKey: "paired.workspace.record.v1") != nil)
        #expect(secrets.accounts == ["device.psk", "phone.noise.priv", "device.relay.priv"])
    }
}

@Test("Nothing paired, or an old record that no longer decodes: nothing migrates and nothing is deleted")
@MainActor
func migrationLeavesUnreadableAlone() throws {
    let fresh = MemorySettings()
    let empty = CompanionPairingStore(settings: fresh, layout: fresh.layout, secrets: MemorySecrets())
    #expect(empty.migrateIfNeeded() == .none)
    #expect(empty.macs.isEmpty)

    let settings = MemorySettings(), secrets = MemorySecrets()
    settings.set(Data("{not json".utf8), forKey: "paired.workspace.record.v1")
    try secrets.save(Data(repeating: 1, count: 32), account: "device.psk")
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets)
    #expect(store.migrateIfNeeded() == .none)
    #expect(settings.data(forKey: "paired.workspace.record.v1") != nil)
    #expect(secrets.accounts == ["device.psk"])
}

@Test("A migrated pairing with missing keys still migrates; connecting then finds them missing, as before")
@MainActor
func migrationWithMissingKeys() throws {
    let settings = MemorySettings(), secrets = MemorySecrets()
    settings.set(try JSONEncoder().encode(record()), forKey: "paired.workspace.record.v1")
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets)
    guard case .migrated(let mac) = store.migrateIfNeeded() else { Issue.record("not migrated"); return }
    #expect(store.keys(for: mac.id) == .missing)
}

// MARK: - Keys per Mac

@Test("Each Mac's keys are its own: separate keychain accounts, each read returns only its Mac's keys")
@MainActor
func keysIsolatedPerMac() throws {
    let settings = MemorySettings(), secrets = MemorySecrets()
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
    let a = try store.add(keys(record(machine: "m-a", pub: Data(repeating: 0xA, count: 32)), 10)).mac
    let b = try store.add(keys(record(machine: "m-b", pub: Data(repeating: 0xB, count: 32)), 20)).mac
    #expect(Set(a.keyAccounts).isDisjoint(with: b.keyAccounts))
    #expect(store.keys(for: a.id) == .present([Data(repeating: 10, count: 32), Data(repeating: 11, count: 32), Data(repeating: 12, count: 32)]))
    #expect(store.keys(for: b.id) == .present([Data(repeating: 20, count: 32), Data(repeating: 21, count: 32), Data(repeating: 22, count: 32)]))
    #expect(store.activeId == b.id)
    #expect(store.macs.map(\.id) == [a.id, b.id])
}

@Test("Removing one Mac deletes only its keys and slot; the other keeps everything and becomes active")
@MainActor
func removingOneMacKeepsTheOther() throws {
    let settings = MemorySettings(), secrets = MemorySecrets()
    try writeLegacy(settings, secrets, record: record(machine: "m-a"), label: nil)
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
    guard case .migrated(let a) = store.migrateIfNeeded() else { Issue.record("not migrated"); return }
    let b = try store.add(keys(record(machine: "m-b", pub: Data(repeating: 0xB, count: 32)), 20)).mac
    let aKeys = store.keys(for: a.id)

    #expect(store.remove(b.id) == b)
    #expect(store.macs == [a])
    #expect(store.activeId == a.id)
    #expect(store.keys(for: a.id) == aKeys)
    #expect(secrets.accounts == Set(a.keyAccounts))
    #expect(store.keys(for: b.id) == .missing)

    // And the other way round: removing the migrated Mac deletes the old-layout items, and only those.
    let c = try store.add(keys(record(machine: "m-c", pub: Data(repeating: 0xC, count: 32)), 30)).mac
    store.remove(a.id)
    #expect(secrets.accounts == Set(c.keyAccounts))
    #expect(store.activeId == c.id)
    store.remove(c.id)
    #expect(store.macs.isEmpty && store.activeId == nil && secrets.accounts.isEmpty)
}

@Test("Pairing the same Mac again replaces its slot (old keys deleted) and leaves the other Mac alone")
@MainActor
func pairingAgainReplacesOnlyThatMac() throws {
    let settings = MemorySettings(), secrets = MemorySecrets()
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
    let a1 = try store.add(keys(record(machine: "m-a", device: "dev-1"), 10)).mac
    let b = try store.add(keys(record(machine: "m-b", pub: Data(repeating: 0xB, count: 32)), 20)).mac
    let (a2, replaced) = try store.add(keys(record(machine: "m-a", device: "dev-2"), 40))
    #expect(replaced == [a1])
    #expect(Set(store.macs.map(\.id)) == [b.id, a2.id])
    #expect(store.keys(for: a1.id) == .missing)
    #expect(Set(secrets.accounts) == Set(b.keyAccounts + a2.keyAccounts))
    #expect(store.keys(for: b.id) == .present([Data(repeating: 20, count: 32), Data(repeating: 21, count: 32), Data(repeating: 22, count: 32)]))
}

@Test("A pairing whose keys can't all be saved stores nothing (no slot, no stray key)")
@MainActor
func addIsAllOrNone() throws {
    let settings = MemorySettings(), secrets = MemorySecrets()
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: { "00000000000000aa" })
    secrets.failing = ["mac.00000000000000aa.device.relay.priv"]
    #expect(throws: CompanionPairingStoreError.keysNotSaved) { try store.add(keys(record(), 1)) }
    #expect(store.macs.isEmpty)
    #expect(secrets.accounts.isEmpty)
}

@Test("A hello's record may refresh a Mac's paths, never swap in another Mac's identity")
@MainActor
func updateRecordKeepsIdentity() throws {
    let fresh = MemorySettings()
    let store = CompanionPairingStore(settings: fresh, layout: fresh.layout, secrets: MemorySecrets(), makeId: counterIds())
    let a = try store.add(keys(record(machine: "m-a"), 10)).mac
    let moved = a.record.with(paths: [CompanionPath(kind: .direct, url: "ws://192.168.1.44:4199/v1/direct")])
    store.updateRecord(a.id, moved)
    #expect(store.mac(a.id)?.record == moved)
    store.updateRecord(a.id, record(machine: "m-b", pub: Data(repeating: 0xB, count: 32)))
    #expect(store.mac(a.id)?.record == moved)
}

// MARK: - Pinned connections

@Test("A connection pinned to Mac A refuses Mac B's record before opening any socket, and never pairs")
func pinnedClientRefusesOtherMac() async throws {
    let h = try Harness()
    let aRecord = await h.mac.record()
    let box = h.box, mac = h.mac
    // An explicit timer, as the app and the Harness pass (see CompanionRelayClient.defaultSleep).
    let pinned = CompanionRelayClient(pinnedTo: CompanionMacPin(record: aRecord), healthProbe: { url, _ in box.probe(url) },
                                      sleep: { try await Task.sleep(for: $0) }, socketFactory: { box.open($0, mac: mac) })
    let other = try FakeMac()
    let bRecord = await other.record()
    let phoneKey = X25519KeyPair.generate().privateKey
    let relayKey = Curve25519.Signing.PrivateKey().rawRepresentation
    var refused: Error?
    do {
        _ = try await pinned.connect(record: bRecord, devicePsk: other.devicePsk, phoneNoisePriv: phoneKey, deviceRelayPriv: relayKey)
    } catch { refused = error }
    #expect(refused as? CompanionMacRoutingError == .otherMac)
    #expect(box.requests.isEmpty && box.probed.isEmpty)
    let qr = await mac.pairingQR()
    var pairing: Error?
    do {
        _ = try await pinned.pair(qr: qr, deviceName: "x", onCodeReady: { _ in }, persist: { _ in })
    } catch { pairing = error }
    #expect(pairing as? CompanionMacRoutingError == .pinned)
    #expect(box.requests.isEmpty)
    // Its own Mac still connects.
    box.answer("192.168.1.20", machineId: "m-1")
    _ = try await pinned.connect(record: aRecord, devicePsk: mac.devicePsk, phoneNoisePriv: phoneKey, deviceRelayPriv: relayKey)
    #expect(await pinned.isConnected)
}

@Test("Mac B answering on Mac A's address (same workspace and machine ids) can't complete A's session or see a request")
func otherMacCantAnswerForThisOne() async throws {
    let a = try FakeMac()
    let b = try FakeMac()
    let box = SocketBox()
    box.answer("192.168.1.20", machineId: "m-1")
    // Every socket reaches Mac B (a stale address, or a relay that forwards to the wrong Mac).
    let client = CompanionRelayClient(healthProbe: { url, _ in box.probe(url) }, sleep: { try await Task.sleep(for: $0) },
                                      socketFactory: { box.open($0, mac: b) })
    let aRecord = await a.record(paths: [directLAN])
    let phoneKey = X25519KeyPair.generate().privateKey
    let relayKey = Curve25519.Signing.PrivateKey().rawRepresentation
    var failure: Error?
    do {
        _ = try await client.connect(record: aRecord, devicePsk: a.devicePsk, phoneNoisePriv: phoneKey, deviceRelayPriv: relayKey)
    } catch { failure = error }
    #expect(failure != nil)
    #expect(await client.isConnected == false)
    #expect(await b.methods.isEmpty)
}

@Test("A frame sealed in Mac B's session never opens in Mac A's, even for the same phone key and prologue")
func framesDontCrossSessions() throws {
    let phone = X25519KeyPair.generate()
    let macA = X25519KeyPair.generate(), macB = X25519KeyPair.generate()
    let psk = Data(repeating: 5, count: 32)
    let prologue = try CompanionDerivations.sessionPrologue(workspaceId: "ws-1", deviceId: "dev-1", recoveryGeneration: String(repeating: "0", count: 32))
    func session(_ mac: X25519KeyPair) throws -> (phone: NoiseTransportSession, mac: NoiseTransportSession) {
        let initiator = try NoiseIKpsk2Initiator(localStatic: phone, remoteStaticPublicKey: mac.publicKey, psk: psk, prologue: prologue)
        let responder = try NoiseIKpsk2Responder(localStatic: mac, psk: psk, prologue: prologue)
        _ = try responder.readMessage1(try initiator.writeMessage1(payload: Data()))
        let (msg2, macSession) = try responder.writeMessage2(payload: Data())
        let (_, phoneSession) = try initiator.readMessage2(msg2)
        return (phoneSession, macSession)
    }
    let a = try session(macA), b = try session(macB)
    let fromB = try b.mac.encrypt(Data(#"{"ok":true,"result":{"approved":true}}"#.utf8))
    #expect(throws: (any Error).self) { _ = try a.phone.decrypt(fromB) }
    // And A's session fails closed after it: nothing more is read on it, not even A's own next frame.
    let next = try a.mac.encrypt(Data("hi".utf8))
    #expect(throws: (any Error).self) { _ = try a.phone.decrypt(next) }
}

@Test("A value addressed to one Mac is refused for another, or when none is on screen")
func macAddressedRefusesOtherMacs() throws {
    let prepared = MacAddressed("challenge-from-A", mac: "aaaa")
    #expect(try prepared.value(for: "aaaa") == "challenge-from-A")
    #expect(throws: CompanionMacRoutingError.notActive) { _ = try prepared.value(for: "bbbb") }
    #expect(throws: CompanionMacRoutingError.notActive) { _ = try prepared.value(for: nil) }
}

@Test("A workflow decision and its errors stay with the pairing that opened the card")
@MainActor
func workflowDecisionAcrossMacs() async throws {
    let settings = MemorySettings()
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: MemorySecrets(), makeId: counterIds())
    let now = Date(timeIntervalSince1970: 1)
    let a = try store.add(keys(record(machine: "m-a", pub: Data(repeating: 10, count: 32)), 10), now: now).mac
    let b = try store.add(keys(record(machine: "m-b", pub: Data(repeating: 11, count: 32)), 20), now: now).mac
    let source = DemoCompanionSource(latency: .zero)
    let flow = CompanionDemoFlow.read.flow.id, card = CompanionDemoFlow.read.card.id
    enum Step { case unchanged, cardRead, skillRead, staleError, inactive, currentError, wrongCard }
    for step in [Step.unchanged, .cardRead, .skillRead, .staleError, .inactive, .currentError, .wrongCard] {
        store.setActive(a.id, now: now)
        var presented: FlowCardRead?
        let expectedCard = step == .wrongCard ? card + 1 : card
        let problem = await FlowDecisionRunner.open(flow: flow, card: expectedCard, currentScope: { store.activeId }, readCard: { scope in
            #expect(scope == a.id)
            let read = try await source.flowCard(flow: flow, card: card)
            if step == .cardRead { store.setActive(b.id, now: now) }
            return read
        }, readSkill: { scope in
            #expect(scope == a.id && store.activeId == a.id)
            if step == .inactive { throw CompanionMacRoutingError.notActive }
            if step == .staleError { store.setActive(b.id, now: now) }
            if step == .staleError || step == .currentError {
                throw CompanionRPCError(code: CompanionRPCError.notFound, message: "Card removed")
            }
            let skill = try await source.workflowSkillRead(flow: flow, card: card)
            #expect(skill.session == nil)
            if step == .skillRead { store.setActive(b.id, now: now) }
            return skill.session
        }, present: { read, _, _ in presented = read })
        #expect(presented == (step == .unchanged ? CompanionDemoFlow.read : nil))
        switch step {
        case .currentError: #expect(problem == "Card removed")
        case .wrongCard: #expect(problem != nil)
        default: #expect(problem == nil, "Unexpected failure during \(step)")
        }
    }
}

// MARK: - Per-Mac data on disk

private func tempDir() -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("macs-\(UUID().uuidString)", isDirectory: true)
    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    return url
}

@Test("Removing one Mac wipes only its snapshot, chat book (drafts) and Canvas images")
func perMacDataWipe() throws {
    let snapshots = CompanionSnapshotStore(directory: tempDir())
    try snapshots.save(CompanionSnapshot(machineId: "m-a", deviceId: "d-a", savedAt: Date(), workspaceLabel: "A"))
    try snapshots.save(CompanionSnapshot(machineId: "m-b", deviceId: "d-b", savedAt: Date(), workspaceLabel: "B"))
    snapshots.delete(machineId: "m-a", deviceId: "d-a")
    #expect(snapshots.load(machineId: "m-a", deviceId: "d-a") == nil)
    #expect(snapshots.load(machineId: "m-b", deviceId: "d-b")?.workspaceLabel == "B")

    let books = CompanionChatBookStore(directory: tempDir())
    var a = CompanionChatBook(machineId: "m-a", deviceId: "d-a")
    a.setDraft("for A only", for: "lead")
    var b = CompanionChatBook(machineId: "m-b", deviceId: "d-b")
    b.setDraft("for B only", for: "lead")
    try books.save(a)
    try books.save(b)
    books.delete(machineId: "m-a", deviceId: "d-a")
    #expect(books.load(machineId: "m-a", deviceId: "d-a").drafts.isEmpty)
    #expect(books.load(machineId: "m-b", deviceId: "d-b").drafts["lead"] == "for B only")

    let canvas = CanvasImageCache(directory: tempDir())
    let png = CanvasImageData(key: "k1", data: Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] + Array(repeating: 0, count: 32)))
    #expect(canvas.save(png, scope: "m-a\u{0}d-a", project: "p", kind: .thumb, ticket: canvas.ticket()))
    #expect(canvas.save(png, scope: "m-b\u{0}d-b", project: "p", kind: .thumb, ticket: canvas.ticket()))
    canvas.delete(scope: "m-a\u{0}d-a")
    #expect(canvas.load(scope: "m-a\u{0}d-a", project: "p", key: "k1", kind: .thumb) == nil)
    #expect(canvas.load(scope: "m-b\u{0}d-b", project: "p", key: "k1", kind: .thumb) != nil)
}

// MARK: - Glance across Macs

private func glanceRow(_ id: String, _ title: String, rank: Int) throws -> WorkRow {
    try JSONDecoder().decode(WorkRow.self, from: JSONSerialization.data(withJSONObject: [
        "id": id, "title": title, "href": "/t/\(id)", "project": "toolroll", "age": "3m",
        "status": ["label": rank == 0 ? "Plan ready" : "Running", "tone": "x", "token": "x"],
        "word": ["word": "w", "tone": ""], "ask": NSNull(), "chip": NSNull(), "group": "rest", "rank": rank,
        "check": NSNull(), "landed": NSNull(), "detail": NSNull(), "problem": NSNull(), "need": NSNull(), "waiting": NSNull(),
    ]))
}

private func macSnapshot(_ machine: String, label: String, needs: [WorkRow], running: [WorkRow], at: TimeInterval) -> CompanionSnapshot {
    CompanionSnapshot(
        machineId: machine, deviceId: "d", savedAt: Date(timeIntervalSince1970: at), workspaceLabel: label, needsCount: needs.count,
        inbox: ["needs-you": InboxPage(rows: needs, otherNeeds: [], next: nil), "running": InboxPage(rows: running, otherNeeds: [], next: nil)]
    )
}

@Test("Widgets across Macs: counts add up, rows keep their Mac, labels stay generic, the oldest time shows")
func glanceAcrossMacs() throws {
    let a = macSnapshot("m-a", label: "Studio Mac", needs: [try glanceRow("t-1", "Fix login", rank: 0)], running: [try glanceRow("t-2", "Docs", rank: 1)], at: 2000)
    // The same task id on the other Mac is a different task.
    let b = macSnapshot("m-b", label: "Desk Mac", needs: [try glanceRow("t-1", "Other Mac's task", rank: 0)], running: [], at: 1000)

    let off = try #require(CompanionGlance(sources: [("aaaa", a), ("bbbb", b)], showTitles: false))
    #expect(off.needsCount == 2 && off.runningCount == 1)
    #expect(off.workspaceLabel == "2 Macs")
    #expect(off.macCount == 2)
    #expect(off.savedAt == Date(timeIntervalSince1970: 1000))
    #expect(off.needs.map(\.mac) == ["aaaa", "bbbb"])
    #expect(off.needs.allSatisfy { $0.title == nil })
    #expect(off.openableTasks.count == 3)
    #expect(off.needs[1].route == .macTask(mac: "bbbb", task: "t-1"))
    #expect(CompanionActivityContent(glance: off).workspaceLabel == "2 Macs")
    #expect(CompanionActivityContent(glance: off).route == .macTask(mac: "aaaa", task: "t-1"))

    let on = try #require(CompanionGlance(sources: [("aaaa", a), ("bbbb", b)], showTitles: true))
    #expect(on.workspaceLabel == "2 Macs")
    #expect(on.hidingTitles().workspaceLabel == "2 Macs")
    #expect(on.visible(locked: true).needs.allSatisfy { $0.title == nil })

    let one = try #require(CompanionGlance(sources: [("aaaa", a)], showTitles: true))
    #expect(one.workspaceLabel == "Studio Mac")
    #expect(one.hidingTitles().workspaceLabel == "Your Mac")
    #expect(CompanionGlance(sources: [], showTitles: true) == nil)
}

@Test("A task link names its Mac and round-trips; a malformed Mac part is refused")
func macTaskRoutes() {
    let route = CompanionSystemRoute.macTask(mac: "0123456789abcdef", task: "t-1")
    #expect(route.url.absoluteString == "toolroll://mac/0123456789abcdef/task/t-1")
    #expect(CompanionSystemRoute(url: route.url) == route)
    for bad in ["toolroll://mac/abc/task/", "toolroll://mac/abc/task/t-1/x", "toolroll://mac//task/t-1", "toolroll://mac/abc/lead/t-1",
                "toolroll://mac/..%2F/task/t-1", "toolroll://mac/abc", "toolroll://task/t-1/abc", "toolroll://mac/abc/task/t-1?approve=1"] {
        #expect(CompanionSystemRoute(url: URL(string: bad)!) == nil, "\(bad)")
    }
}

// MARK: - All Macs

@Test("All Macs sums each Mac's last read; a refused Mac shows nothing of its work; another pairing's snapshot is ignored")
func allMacsSummaries() throws {
    let a = PairedMac(id: "aaaa", record: record(machine: "m-a", device: "d"), label: "Studio Mac", keyPrefix: "mac.aaaa.", lastUsedAt: Date())
    let b = PairedMac(id: "bbbb", record: record(machine: "m-b", device: "d"), label: nil, keyPrefix: "mac.bbbb.", lastUsedAt: Date())
    let c = PairedMac(id: "cccc", record: record(machine: "m-c", device: "d"), label: "Old", keyPrefix: "mac.cccc.", lastUsedAt: Date())
    let snaps = [
        "aaaa": macSnapshot("m-a", label: "x", needs: [try glanceRow("t-1", "A", rank: 0)], running: [try glanceRow("t-2", "B", rank: 1)], at: 1),
        "bbbb": macSnapshot("m-b", label: "x", needs: [try glanceRow("t-9", "secret", rank: 0)], running: [], at: 1),
        // A snapshot for another pairing of C (stale device): not shown as C's.
        "cccc": macSnapshot("m-other", label: "x", needs: [try glanceRow("t-5", "nope", rank: 0)], running: [], at: 1),
    ]
    let out = CompanionMacSummaries.make(macs: [a, b, c], snapshots: snaps, reach: ["aaaa": .reachable, "bbbb": .refused])
    #expect(out.map(\.needsCount) == [1, 0, 0])
    #expect(out[0].runningCount == 1 && out[0].needs.map(\.id) == ["t-1"])
    #expect(out[1].reach == .refused && out[1].needs.isEmpty)
    #expect(out[2].needs.isEmpty && out[2].savedAt == nil)
    #expect(out[1].label == "Studio Mac")
}

// MARK: - The layout file

@Test("The layout file: absent until written; a write replaces it whole and leaves no temporary file; a folder in its place is unreadable")
func layoutFileIsAtomic() throws {
    let dir = tempDir()
    let file = CompanionLayoutFile(url: dir.appendingPathComponent("p/macs.json"))
    #expect(file.read() == .absent)
    try file.write(Data("one".utf8))
    try file.write(Data("two".utf8))
    #expect(file.read() == .data(Data("two".utf8)))
    let names = try FileManager.default.contentsOfDirectory(atPath: dir.appendingPathComponent("p").path)
    #expect(names == ["macs.json"])
    let blocked = CompanionLayoutFile(url: dir.appendingPathComponent("blocked"))
    try FileManager.default.createDirectory(at: blocked.url, withIntermediateDirectories: true)
    #expect(blocked.read() == .unreadable)
    #expect(throws: (any Error).self) { try blocked.write(Data("x".utf8)) }
    #expect(blocked.read() == .unreadable)
}

@Test("The receipt is in the same durable write as the migrated slot; a development build's settings layout moves to the file")
@MainActor
func receiptIsDurableWithTheLayout() throws {
    let settings = MemorySettings(), secrets = MemorySecrets()
    let old = record()
    try writeLegacy(settings, secrets, record: old, label: nil)
    let legacyBytes = try #require(settings.data(forKey: "paired.workspace.record.v1"))
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
    guard case .migrated = store.migrateIfNeeded() else { Issue.record("not migrated"); return }
    guard case .data(let raw) = settings.layout.stored else { Issue.record("no layout file"); return }
    let onDisk = try JSONDecoder().decode(CompanionMacsLayout.self, from: raw)
    #expect(onDisk.migrated == CompanionPairingStore.digest(legacyBytes))
    #expect(onDisk.macs.first?.record == old)

    let dev = MemorySettings()
    let layout = CompanionMacsLayout(macs: [], active: nil)
    dev.set(try JSONEncoder().encode(layout), forKey: "paired.macs.v2")
    let moved = CompanionPairingStore(settings: dev, layout: dev.layout, secrets: MemorySecrets())
    #expect(!moved.unreadable)
    #expect(dev.data(forKey: "paired.macs.v2") == nil)
    #expect(dev.layout.stored != .absent)
}

@Test("Re-activating the already-active Mac skips writing macs.json; switching to another Mac writes and updates lastUsedAt")
@MainActor
func setActiveSkipsUnchangedWrite() throws {
    let settings = MemorySettings(), secrets = MemorySecrets()
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    let t1 = Date(timeIntervalSince1970: 1_800_000_100)
    let t2 = Date(timeIntervalSince1970: 1_800_000_200)
    let a = try store.add(keys(record(machine: "m-a", pub: Data(repeating: 0xA, count: 32)), 10), now: t0).mac
    let b = try store.add(keys(record(machine: "m-b", pub: Data(repeating: 0xB, count: 32)), 20), now: t1).mac
    #expect(store.activeId == b.id)

    let writesBefore = settings.layout.writeCount
    store.setActive(b.id, now: t2)
    #expect(settings.layout.writeCount == writesBefore)
    #expect(store.mac(b.id)?.lastUsedAt == t1)

    store.setActive(a.id, now: t2)
    #expect(settings.layout.writeCount == writesBefore + 1)
    #expect(store.activeId == a.id)
    #expect(store.mac(a.id)?.lastUsedAt == t2)
}

@Test("loadKeys reads keychain secrets off the main thread and preserves C1 classifications")
@MainActor
func loadKeysRunsOffMainThread() async throws {
    let settings = MemorySettings(), secrets = MemorySecrets()
    let store = CompanionPairingStore(settings: settings, layout: settings.layout, secrets: secrets, makeId: counterIds())
    let mac = try store.add(keys(record(machine: "m-a", pub: Data(repeating: 0xA, count: 32)), 10)).mac

    let present = await store.loadKeys(for: mac.id)
    #expect(present == .present([Data(repeating: 10, count: 32), Data(repeating: 11, count: 32), Data(repeating: 12, count: 32)]))
    #expect(!secrets.readOnMainThread)

    secrets.readFailures[mac.keyAccounts[1]] = errSecInteractionNotAllowed
    #expect(await store.loadKeys(for: mac.id) == .unavailable(errSecInteractionNotAllowed))
    secrets.readFailures.removeAll()

    secrets.delete(account: mac.keyAccounts[0])
    #expect(await store.loadKeys(for: mac.id) == .partial)

    for account in mac.keyAccounts { secrets.delete(account: account) }
    #expect(await store.loadKeys(for: mac.id) == .missing)
    #expect(await store.loadKeys(for: "unknown-mac") == .missing)
}
