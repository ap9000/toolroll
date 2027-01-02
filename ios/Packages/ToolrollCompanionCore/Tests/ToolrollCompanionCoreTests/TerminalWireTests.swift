import Foundation
import Testing
@testable import ToolrollCompanionCore
@testable import ToolrollCompanionTransport

private let terminal = String(repeating: "0", count: 32)
private func records() throws -> [Data] {
    struct Fixture: Decodable { let records: [Data] }
    return try JSONDecoder().decode(Fixture.self, from: repoFixture("companion-terminal.json")).records.map {
        try CompanionFrame.decode($0).payload
    }
}

@Test func terminalReplayAndGridBarrier() throws {
    var wire = TerminalWire(terminal: terminal)
    let r = try records()
    #expect(throws: TerminalFailure.self) { try wire.read(r[4]) }
    for record in r.prefix(6) { _ = try wire.read(record) }
    #expect(throws: TerminalFailure.self) { try wire.read(r[1]) }
    #expect(throws: TerminalFailure.self) { try wire.read(r[5]) }
    #expect(throws: TerminalFailure.self) { try wire.read(Data("\u{4}{\"role\":\"controller\",\"role\":\"observer\",\"epoch\":1,\"owner\":null,\"deadline\":null}".utf8)) }
    let now = Date(timeIntervalSince1970: 1)
    #expect(throws: TerminalFailure.self) { try wire.send(.input("x"), stream: 7, epoch: 1, now: now) }
    _ = try wire.read(Data("\u{4}{\"role\":\"controller\",\"epoch\":2,\"owner\":\"self\",\"deadline\":61000}".utf8))
    let grid = try wire.send(.grid(.init(90, 30)), stream: 7, epoch: 2, now: now)
    #expect(grid.payload.suffix(4) == Data([0,90,0,30]))
    #expect(throws: TerminalFailure.self) { try wire.send(.input("x"), stream: 7, epoch: 2, now: now) }
    _ = try wire.read(r[6])
    #expect(throws: TerminalFailure.self) { try wire.send(.input("x"), stream: 7, epoch: 1, now: now) }
    let key = try wire.send(.input("é"), stream: 7, epoch: 2, now: now)
    #expect(key.seq == 2 && key.type == .termIn && key.payload == Data([1] + Array(0...15) + [0,0,0,0,0,0,0,2,195,169]))
    _ = try wire.read(r[7])
    #expect(throws: TerminalFailure.self) { try wire.send(.input("x"), stream: 7, epoch: 2, now: now) }
}

@Test @MainActor func terminalNoiseRendererCreditsAndCancellation() async throws {
    let h = try Harness(terminals: true)
    _ = try await h.connect()
    let gen = try await h.client.terminalGeneration()
    var input = Array(try records().prefix(5))
    input += Array(repeating: Data("\u{5}\u{1b}[6n".utf8), count: 3)
    await h.mac.set("terminal.attach.v1", .rawChunks(input.enumerated().map { (UInt32($0.offset), String(decoding: $0.element, as: UTF8.self)) }, end: false))
    var order = [String]()
    let token = UUID()
    let watch = Task {
        try await h.client.terminalWatch(gen, id: terminal, operation: nil, token: token, retainRevision: 0) { event in
            switch event {
            case .replay: order.append("replay")
            case .ready: order.append("ready")
            case .output: order.append("live")
            default: break
            }
        }
    }
    try await waitUntil("renderer returned one batch") { await h.mac.credits[3] == 8 }
    #expect(await h.mac.params.last?["retainRevision"] == "0")
    #expect(order == ["replay","ready","live","live","live","live"])
    await h.client.cancelTerminal(token)
    _ = await watch.result
    try await waitUntil("Mac received CANCEL") { await h.mac.cancels.contains(3) }
    await h.client.disconnect()
    _ = try await h.connect()
    await #expect(throws: TerminalFailure.self) {
        try await h.client.terminalSend(gen, token: token, epoch: 1, command: .input("x"), permit: .init())
    }
    #expect(await h.mac.terminalFrames.isEmpty)
}

@Test func terminalKeysPasteAndComposition() throws {
    var parser = TerminalOutputFilter()
    for byte in "\u{1b}]52;c;SECRET\u{7}\u{1b}]5522;x;SECRET\u{1b}\\\u{1b}[?1;2004h".utf8 {
        #expect(!parser.filter(Data([byte])).contains(83))
    }
    #expect(parser.applicationCursor && parser.bracketedPaste)
    let reviewedMode = parser.pasteRevision
    _ = parser.filter(Data("\u{1b}[?2004l\u{1b}[?2004h".utf8))
    #expect(parser.bracketedPaste && parser.pasteRevision != reviewedMode)
    #expect(TerminalCodec.key(126, applicationCursor: parser.applicationCursor) == "\u{1b}OA")
    #expect(TerminalCodec.key(123, control: true, alt: true) == "\u{1b}[1;7D")
    #expect(TerminalCodec.key(characters: "c", control: true) == "\u{3}")
    #expect(TerminalCodec.key(characters: "b", control: true, alt: true) == "\u{1b}\u{2}")
    #expect(TerminalCodec.key(characters: "b", alt: true) == "\u{1b}b")
    #expect(TerminalCodec.link("https://user@example.com") == nil)
    #expect(TerminalCodec.link("file:///tmp") == nil)
    let paste = try #require(TerminalPaste("x\u{1b}[201~\n", bracketed: true))
    #expect(paste.requiresReview && paste.payload == "\u{1b}[200~x\n\u{1b}[201~")
    #expect(TerminalPaste("\u{1b}[2\u{1b}[201~01~", bracketed: true) == nil)
    #expect(TerminalPaste(String(repeating: "a", count: 16384), bracketed: true) == nil)
    var gate = TerminalInputGate()
    gate.enable(epoch: 2)
    gate.mark("ka")
    #expect(gate.commit("か") == "か")
    #expect(gate.commit() == nil)
    for reason in ["rotation", "cancel", "memory warning", "takeover"] {
        let queuedPaste = gate.permit
        gate.mark(reason)
        gate.invalidate()
        gate.enable(epoch: 3)
        #expect(!queuedPaste.valid && gate.commit() == nil)
    }
}

@Test @MainActor func terminalDiscardsInvalidatedPasteBeforeNoiseWrite() async throws {
    let h = try Harness(terminals: true, now: { Date(timeIntervalSince1970: 1) })
    _ = try await h.connect()
    let gen = try await h.client.terminalGeneration()
    let socket = try #require(h.box.socket)
    let token = UUID(), granted = Signal(), resized = Signal()
    let r = try records()
    var initial = Array(r.prefix(6)).map { String(decoding: $0, as: UTF8.self) }
    initial.append("\u{4}{\"role\":\"controller\",\"epoch\":2,\"owner\":\"self\",\"deadline\":61000}")
    await h.mac.set("terminal.attach.v1", .watch(initial))
    let watch = Task {
        try await h.client.terminalWatch(gen, id: terminal, operation: nil, token: token) { event in
            switch event {
            case .role(_, 2, _, _): await granted.fire()
            case .accepted: await resized.fire()
            default: break
            }
        }
    }
    try await waitUntil("positive role") { await granted.isFired }
    try await h.client.terminalSend(gen, token: token, epoch: 2, command: .grid(.init(90, 30)), permit: .init())
    try await waitUntil("host received grid") { await h.mac.terminalFrames.count == 1 }
    await h.mac.push(.init(type: .chunk, streamId: 3, seq: 7, payload: r[6]), socket)
    try await waitUntil("writer grid acknowledged") { await resized.isFired }
    var gate = TerminalInputGate()
    gate.enable(epoch: 2)
    for _ in 0..<3 {
        let old = gate.permit
        gate.invalidate()
        gate.enable(epoch: 2)
        await #expect(throws: TerminalFailure.self) {
            try await h.client.terminalSend(gen, token: token, epoch: 2, command: .input("discard"), permit: old, paste: true)
        }
    }
    try await h.client.terminalSend(gen, token: token, epoch: 2, command: .input("ok"), permit: gate.permit)
    try await waitUntil("only the current key arrived") { await h.mac.terminalFrames.count >= 2 }
    let sent = await h.mac.terminalFrames
    #expect(sent.map(\.seq) == [1, 2])
    #expect(sent.last?.payload.dropFirst(25) == Data("ok".utf8))
    await h.client.cancelTerminal(token)
    _ = await watch.result
    await h.client.disconnect()
}

@MainActor private func hostedWatches() async throws -> (
    Harness, ManualClock, PipeSocket, UInt64, UUID, TerminalPermit, Task<Void, Error>, [Task<Void, Error>]
) {
    let clock = ManualClock()
    let h = try Harness(terminals: true, clock: clock, now: { Date(timeIntervalSince1970: 1) })
    _ = try await h.connectResult(paths: [hostedRelay])
    let socket = try #require(h.box.socket)
    let gen = try await h.client.terminalGeneration()
    let token = UUID(), granted = Signal(), resized = Signal()
    let r = try records()
    var initial = r.prefix(6).map { String(decoding: $0, as: UTF8.self) }
    initial.append("\u{4}{\"role\":\"controller\",\"epoch\":2,\"owner\":\"self\",\"deadline\":61000}")
    await h.mac.set("terminal.attach.v1", .watch(initial))
    let screen = Task {
        try await h.client.terminalWatch(gen, id: terminal, operation: nil, token: token) { event in
            switch event {
            case .role(_, 2, _, _): await granted.fire()
            case .accepted: await resized.fire()
            default: break
            }
        }
    }
    try await waitUntil("writer ready") { await granted.isFired }
    try await h.client.terminalSend(gen, token: token, epoch: 2, command: .grid(.init(90, 30)), permit: .init())
    try await waitUntil("grid sent") { await h.mac.terminalFrames.count == 1 }
    await h.mac.push(.init(type: .chunk, streamId: 3, seq: 7, payload: r[6]), socket)
    try await waitUntil("grid acknowledged") { await resized.isFired }
    let permit = TerminalPermit()
    try await h.client.terminalSend(gen, token: token, epoch: 2, command: .input("once"), permit: permit)
    var readers = [Task<Void, Error>]()
    for method in ["workspace.events", "chat.watch.subscribe", "run.watch.subscribe"] {
        await h.mac.set(method, .silent)
        let watch = try await h.client.watch(method: method, params: [String: String]())
        readers.append(Task { for try await _ in watch { try Task.checkCancellation() } })
    }
    try await waitUntil("all subscriptions open") { await h.mac.methods.count == 5 }
    return (h, clock, socket, gen, token, permit, screen, readers)
}

@Test @MainActor func hostedTerminalReturnsBothCreditBatchesAlongsideThreeWatches() async throws {
    let (h, clock, socket, gen, token, permit, screen, readers) = try await hostedWatches()
    defer { screen.cancel(); for reader in readers { reader.cancel() } }
    let streams: [UInt32] = [3, 5, 7, 9]
    func batch(_ sid: UInt32, _ start: Int) async {
        let data = Data((sid == 3 ? "\u{5}redraw" : "record").utf8)
        for i in start..<(start + 16) {
            await h.mac.push(.init(type: .chunk, streamId: sid, seq: UInt32(i), payload: data), socket)
        }
    }
    // Spend the burst, then refill in one-second steps. Send no more than
    // the two initial batches until the Mac has both grants back.
    // 11 burst rounds, 33 seconds with refill, then 8 more burst rounds.
    let rounds = 52
    for round in 0..<rounds {
        let end = (round + 1) * 16
        for sid in streams { await batch(sid, end - 16 + (sid == 3 ? 8 : 0)) }
        if round == 11 {
            try await waitUntil("credit held at the liveness reserve") { clock.deadlines.contains(.milliseconds(100)) }
        }
        if (11..<44).contains(round) { clock.advance(by: .seconds(1)) }
        try await waitUntil("all watches repaid through \(end)") {
            let credits = await h.mac.credits
            return streams.allSatisfy { credits[$0] == end + ($0 == 3 ? 8 : 0) }
        }
    }
    #expect(await h.mac.pings > 0)
    // 416 credit frames, hello, four requests, two inputs and one ping
    // leave 16 tokens or fewer. Typing must stop before spending the reserve.
    await #expect(throws: TerminalFailure.self) {
        try await h.client.terminalSend(gen, token: token, epoch: 2, command: .input("late"), permit: permit)
    }
    try await waitUntil("only terminal cancelled") { await h.mac.cancels == [3] }
    _ = await screen.result
    readers[1].cancel()
    try await waitUntil("Lead cancelled separately") { await h.mac.cancels.contains(7) }
    for sid: UInt32 in [5, 9] { await batch(sid, rounds * 16) }
    try await waitUntil("remaining watches keep moving") { clock.deadlines.contains(.milliseconds(33100)) }
    clock.advance(by: .seconds(1))
    try await waitUntil("remaining credits restored") {
        let credits = await h.mac.credits
        return credits[5] == (rounds + 1) * 16 && credits[9] == (rounds + 1) * 16
    }
    let sent = await h.mac.terminalFrames
    #expect(sent.map(\.seq) == [1, 2])
    #expect(sent.last?.payload.dropFirst(25) == Data("once".utf8))
    #expect(!socket.isClosed)
    #expect(try await h.client.terminalGeneration() == gen)
    await h.client.disconnect()
}

@Test @MainActor func hostedRequestsProgressUnderSustainedCreditDemand() async throws {
    let (h, clock, socket, gen, token, _, screen, readers) = try await hostedWatches()
    defer { screen.cancel(); for reader in readers { reader.cancel() } }
    let methods = ["work.rows", "chat.send", "passkey.lock"]
    for method in methods { await h.mac.set(method, .result("true")) }
    let streams: [UInt32] = [3, 5, 7, 9]
    var delivered: [UInt32: Int] = [3: 8] // Includes the grid acknowledgement.
    var previous = [UInt32: Int]()
    var replies = 0
    var call: Task<Bool, Error>?
    let finished = Flag(false)

    // Independent relay-core phoneUp buckets, measured on encrypted socket writes
    // including the handshake. Each tick offers 12 records per watch (120/s).
    var frames = 120, bytes = 1_048_576
    var last = (frames: 0, bytes: 0)
    func checkAllowance() throws {
        let sent = socket.traffic
        frames = min(120, frames + 1) - (sent.frames - last.frames)
        bytes = min(1_048_576, bytes + 4_194_304 / 600) - (sent.bytes - last.bytes)
        try #require(frames >= 0 && bytes >= 0)
        last = sent
    }
    for tick in 0..<600 {
        let grants = await h.mac.credits
        for sid in streams {
            let start = delivered[sid, default: 0]
            let end = min(start + 12, 16 + grants[sid, default: 0])
            let data = Data((sid == 3 ? "\u{5}redraw" : "record").utf8)
            for seq in start..<end {
                await h.mac.push(.init(type: .chunk, streamId: sid, seq: UInt32(seq), payload: data), socket)
            }
            delivered[sid] = end
        }
        let due = delivered.mapValues { $0 / 8 * 8 }
        let retry = Duration.milliseconds((tick + 1) * 100)
        try await waitUntil("credit returned or scheduled") {
            if clock.deadlines.contains(retry) { return true }
            let paid = await h.mac.credits
            return streams.allSatisfy { paid[$0, default: 0] == due[$0] }
        }
        if tick.isMultiple(of: 50) {
            let method = methods[replies % methods.count]
            finished.set(false)
            call = Task {
                defer { finished.set(true) }
                return try await h.client.call(method, params: [String: String](), as: Bool.self)
            }
            let deadline = Duration.milliseconds(tick * 100) + .seconds(30)
            try await waitUntil("RPC submitted") { finished.value || clock.deadlines.contains(deadline) }
        }
        if tick % 50 == 5, let call {
            try await waitUntil("RPC completed within five refills") { finished.value }
            #expect(try await call.value)
            replies += 1
        }
        if tick % 50 == 49 {
            for sid in streams { #expect(grants[sid, default: 0] > previous[sid, default: 0]) }
            previous = grants
        }
        try checkAllowance()
        clock.advance(by: .milliseconds(100))
    }
    #expect(replies == 12)
    #expect(Array(await h.mac.methods.dropFirst(5)) == Array(repeating: methods, count: 4).flatMap { $0 })
    #expect(await h.mac.pings >= 2)
    #expect(await h.mac.cancels.isEmpty)
    try await h.client.terminalSend(gen, token: token, epoch: 2, command: .release, permit: .init())
    try await waitUntil("release sent under load") { await h.mac.terminalFrames.count >= 3 }
    try checkAllowance()
    let sent = await h.mac.terminalFrames
    #expect(sent.map(\.seq) == [1, 2, 3])
    #expect(sent[1].payload.dropFirst(25) == Data("once".utf8))
    #expect(sent[2].payload.first == 3)
    #expect(!socket.isClosed)
    #expect(try await h.client.terminalGeneration() == gen)
    await h.client.disconnect()
}

@Test func hostedRefillSkipsCancelledAndExpiredRequests() async throws {
    let clock = ManualClock()
    let h = try Harness(terminals: true, clock: clock)
    _ = try await h.connectResult(paths: [hostedRelay])
    let params = [String: String]()
    await h.mac.set("work.rows", .result("true"))
    // Hello and 99 reads leave only the control reserve, with no credit traffic.
    for _ in 0..<99 { _ = try await h.client.callRaw("work.rows", params: params) }
    let cancelled = Task { try await h.client.callRaw("chat.send", params: params) }
    try await waitUntil("send queued") { clock.deadlines.contains(.milliseconds(100)) }
    cancelled.cancel()
    await #expect(throws: CancellationError.self) { try await cancelled.value }
    let expired = Task { try await h.client.callRaw("chat.send", params: params, timeout: .milliseconds(50)) }
    try await waitUntil("second send queued") { clock.deadlines.contains(.milliseconds(50)) }
    clock.advance(by: .milliseconds(50))
    await #expect(throws: CompanionRPCError.self) { try await expired.value }

    await h.mac.set("workspace.events", .silent)
    let watch = try await h.client.watch(method: "workspace.events", params: params)
    let read = Task { try await h.client.call("work.rows", params: params, as: Bool.self) }
    try await waitUntil("read queued after subscription") { clock.deadlines.contains(.seconds(30) + .milliseconds(50)) }
    clock.advance(by: .seconds(1))
    try await waitUntil("both requests delivered") { await h.mac.methods.count >= 102 }
    #expect(try await read.value)
    #expect(await h.mac.methods.suffix(2) == ["workspace.events", "work.rows"])
    #expect(await h.mac.methods.contains("chat.send") == false)
    #expect(await h.mac.cancels.isEmpty)
    await h.client.disconnect()
    withExtendedLifetime(watch) {}
}

@Test @MainActor func terminalExitKeepsRevocationSubscription() async throws {
    let h = try Harness(terminals: true)
    _ = try await h.connect()
    let gen = try await h.client.terminalGeneration()
    let socket = try #require(h.box.socket)
    var initial = try records().prefix(5).map { String(decoding: $0, as: UTF8.self) }
    initial.append("\u{9}{\"code\":0,\"signal\":null}")
    await h.mac.set("terminal.attach.v1", .watch(initial))
    let exit = Signal()
    let watch = Task {
        try await h.client.terminalWatch(gen, id: terminal, operation: nil, token: UUID(), retainRevision: 3) { event in
            if case .exit = event { await exit.fire() }
        }
    }
    try await waitUntil("renderer received exit") { await exit.isFired }
    #expect(await h.mac.params.last?["retainRevision"] == "3")
    await h.mac.push(.init(type: .error, streamId: 3, seq: 0, payload: Data(#"{"code":"not_found"}"#.utf8)), socket)
    do {
        try await watch.value
        Issue.record("Retained screen lost the revocation")
    } catch let error as CompanionRPCError {
        #expect(error.code == "not_found")
    }
    #expect(!socket.isClosed)
    await h.client.disconnect()
}

@Test func terminalNegotiationIsOnByDefaultAndRequiresMacSupport() async throws {
    let mac = try FakeMac(), box = SocketBox()
    let client = CompanionRelayClient(healthProbe: { _, _ in nil },
        sleep: { try await Task.sleep(for: $0) }, socketFactory: { box.open($0, mac: mac) })
    await #expect(throws: TerminalFailure.self) { try await client.terminalGeneration() }
    let result = try await client.connect(record: mac.record(paths: [hostedRelay]), devicePsk: mac.devicePsk,
        phoneNoisePriv: X25519KeyPair.generate().privateKey,
        deviceRelayPriv: Data(repeating: 1, count: 32))
    #expect(result.hello.features?.contains("terminals.v1") == true)
    let generation = try await client.terminalGeneration()
    do {
        _ = try await client.terminalSettings(generation)
        Issue.record("A Mac without terminal settings accepted the read")
    } catch TerminalFailure.unavailable {}
    await client.disconnect()
    let legacy = try Harness(terminals: false)
    _ = try await legacy.connect()
    await #expect(throws: TerminalFailure.self) { try await legacy.client.terminalGeneration() }
    await legacy.client.disconnect()
}

@Test func hostedRedrawPressureReservesOtherWatchGrants() throws {
    var budget = TerminalBudget()
    let output = try CompanionFrame.creditFrame(streamId: 3, grant: 8)
    var paid = 0
    // Offer 120 small redraws/s for a minute. Each eight would need a
    // grant. The host must instead slow down while every other watch moves.
    for tick in 0..<900 {
        let now = Double(tick) / 15
        do {
            try budget.charge(output, terminalCredit: true, at: now)
            paid += 1
        } catch TerminalFailure.slow {}
        if tick.isMultiple(of: 15) {
            for sid: UInt32 in [5, 7, 9] {
                try budget.charge(.creditFrame(streamId: sid, grant: 8), terminalCredit: false, at: now)
            }
        }
        if tick.isMultiple(of: 150) {
            try budget.charge(.init(type: .ping, streamId: 0, seq: UInt32(tick)), terminalCredit: false, at: now)
        }
    }
    #expect((420...480).contains(paid))
}

@Test func terminalAccessReviewPreservesScopeAndRoute() throws {
    let json = """
    {"device":"phone","principal":"scope","revision":0,"level":"watch","relay":"wss://relay.test",
     "approvedRelay":"wss://relay.test","projects":[{"id":"a","name":"Atlas","choice":"off","away":false}]}
    """
    let settings = try JSONDecoder().decode(TerminalSettings.self, from: Data(json.utf8))
    var edit = settings.draft
    #expect(edit.level == .watch && edit.revision == 0)
    #expect(settings.projects.first?.choice == .off)
    edit.exceptions["a"] = .inherit
    let encoded = try JSONEncoder().encode(edit)
    #expect(try JSONDecoder().decode(TerminalSettings.Edit.self, from: encoded) == edit)
    #expect(settings.accepts(edit))
    edit.relay = "wss://other.test"
    #expect(!settings.accepts(edit))
    edit.relay = ""
    edit.exceptions["unknown"] = .control
    #expect(!settings.accepts(edit))
}

@Test func terminalListDistinguishesUnavailableOffAndNoSessions() throws {
    func read(_ content: String) throws -> PhoneTerminalList {
        try JSONDecoder().decode(PhoneTerminalList.self, from: Data(content.utf8))
    }
    let old = try read(#"{"terminals":[],"projects":[]}"#)
    let off = try read(#"{"terminals":[],"projects":[],"accessOff":true}"#)
    let empty = try read(#"{"terminals":[],"projects":[],"accessOff":false}"#)
    #expect(TerminalListState(list: nil, supportsSettings: true) == .unreachable)
    #expect(TerminalListState(list: old, supportsSettings: false) == .macSettings)
    #expect(TerminalListState(list: off, supportsSettings: true) == .off)
    #expect(TerminalListState(list: empty, supportsSettings: true) == .empty)
}

@Test func terminalSettingsOverNoiseBindsTheReviewedEdit() async throws {
    let h = try Harness(terminals: true)
    let initial = #"{"device":"dev-1","principal":"review","revision":0,"level":"watch","relay":"","projects":[]}"#
    await h.mac.set("terminal.settings.v1", .result(initial))
    _ = try await h.connect()
    let gen = try await h.client.terminalGeneration()
    let settings = try await h.client.terminalSettings(gen)
    #expect(settings.level == .watch && settings.revision == 0)
    let success = #"{"saved":true}"#
    await h.mac.set("terminal.save.v1", .result(success))
    var lower = settings.draft
    lower.level = .off
    let lowered = try await h.client.saveTerminalSettings(gen, edit: lower)
    #expect(lowered == nil)
    func request(_ expected: String) async throws {
        let data = try #require(await h.mac.lastTerminalSave)
        let body = try JSONSerialization.jsonObject(with: data) as! NSDictionary
        let terms = try JSONSerialization.jsonObject(with: Data(expected.utf8)) as! NSDictionary
        #expect(body == terms)
    }
    try await request(#"{"edit":{"device":"dev-1","principal":"review","revision":0,"before":"watch","previousRelay":"","level":"off","relay":"","exceptions":{}}}"#)
    let off = #"{"device":"dev-1","principal":"updated","revision":1,"level":"off","relay":"","projects":[]}"#
    await h.mac.set("terminal.settings.v1", .result(off))
    var raise = try await h.client.terminalSettings(gen).draft
    raise.level = .watch
    let edit = #"{"device":"dev-1","principal":"updated","revision":1,"before":"off","previousRelay":"","level":"watch","relay":"","exceptions":{}}"#
    let approval = #"{"challenge":"proof","rpId":"toolroll.dev","allowCredentials":[{"id":"key","type":"public-key"}],"userVerification":"required","verb":"terminal","wording":"Change terminal access for this phone","expiresAt":"2026-12-28T17:01:00Z"}"#
    let pending = #"{"saved":false,"edit":\#(edit),"approval":\#(approval)}"#
    await h.mac.set("terminal.save.v1", .result(pending.replacingOccurrences(of: "watch", with: "control")))
    do {
        _ = try await h.client.saveTerminalSettings(gen, edit: raise)
        Issue.record("The Mac changed the requested level")
    } catch TerminalFailure.invalid {}
    await h.mac.set("terminal.save.v1", .result(pending))
    let review = try await h.client.saveTerminalSettings(gen, edit: raise)
    let challenge = try #require(review?.challenge)
    #expect(challenge == "proof")
    try await request(#"{"edit":\#(edit)}"#)
    let proof = WebAuthnAssertion(credentialId: "key", clientDataJSON: "data", authenticatorData: "auth", signature: "signature", userHandle: "user")
    await h.mac.set("terminal.save.v1", .result(success))
    let saved = try await h.client.saveTerminalSettings(gen, edit: raise, challenge: challenge, assertion: proof)
    #expect(saved == nil)
    try await request(#"{"edit":\#(edit),"challenge":"proof","assertion":{"credentialId":"key","clientDataJSON":"data","authenticatorData":"auth","signature":"signature","userHandle":"user"}}"#)
    await h.mac.set("terminal.save.v1", .error(code: "not_found", message: "Access changed"))
    do {
        _ = try await h.client.saveTerminalSettings(gen, edit: raise)
        Issue.record("A stale save succeeded")
    } catch let error as CompanionRPCError {
        #expect(error.code == "not_found")
    }
    await h.client.disconnect()
    let legacy = try Harness(terminals: true)
    _ = try await legacy.connect()
    let old = try await legacy.client.terminalGeneration()
    do {
        _ = try await legacy.client.saveTerminalSettings(old, edit: raise)
        Issue.record("A Mac without settings accepted the edit")
    } catch TerminalFailure.unavailable {}
    #expect(await legacy.mac.lastTerminalSave == nil)
    await legacy.client.disconnect()
}
