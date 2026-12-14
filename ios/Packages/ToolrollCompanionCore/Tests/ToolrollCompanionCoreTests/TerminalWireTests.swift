import Foundation
import Testing
@testable import ToolrollCompanionCore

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
        try await h.client.terminalWatch(gen, id: terminal, operation: nil, token: token) { event in
            switch event {
            case .replay: order.append("replay")
            case .ready: order.append("ready")
            case .output: order.append("live")
            default: break
            }
        }
    }
    try await waitUntil("renderer returned one batch") { await h.mac.credits[3] == 8 }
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
