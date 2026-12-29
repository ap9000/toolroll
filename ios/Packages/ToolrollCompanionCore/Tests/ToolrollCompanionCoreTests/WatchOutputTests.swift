import Foundation
import Testing
@testable import ToolrollCompanionCore

@Test("The activity and terminal keep the author of each live update")
func liveAuthors() throws {
    let records = try JSONDecoder().decode([LiveRecord].self, from: repoFixture("live-words.json"))
    let rows = WatchActivity.rows(records.map { WatchEntry($0) }, live: true)
    #expect(rows.map(\.latestLine) == ["Reading the tests", "Toolroll · Part 4 of 14", "Reviewer · Checking totals"])
    let text = String(decoding: WatchOutput(records).replay(after: 0), as: UTF8.self)
    #expect(text == "Reading the tests\r\nToolroll › Part 4 of 14\r\nReviewer › Part 4 of 14\r\nReviewer › Checking totals\r\n")
}

@Test("Records cannot inject clipboard, link, query or cursor controls even across record boundaries")
func watchOutputEscapesControls() throws {
    let attacks = [
        "\u{1b}]52;c;?\u{7}", "\u{1b}]52;c;YQ==\u{1b}\\", "\u{9d}5522;type=read\u{9c}",
        "\u{1b}]5522;type=write", ";YQ==\u{1b}\\", "\u{1b}]8;;https://example.org\u{7}",
        "\u{1b}[6n\u{1b}[c\u{9b}5n\u{1b}]10;?\u{7}", "\u{1b}\u{301}", "]52;c;?\u{7}",
        "\u{1b}[2J\r\u{8}\u{0}\u{202e}ok"
    ]
    var output = WatchOutput(attacks.map { LiveRecord(kind: .say, text: [$0]) })
    let payload = attacks.joined()
    output.append(.init(kind: .step, stepKind: payload, target: payload))
    output.append(.init(kind: .done, ok: false, out: [payload]))
    output.append(.init(kind: .child, desc: payload))
    let rendered = try #require(String(data: output.replay(after: 0), encoding: .utf8))
    let unstyled = rendered.replacingOccurrences(of: "\u{1b}\\[(34|31|0)m", with: "", options: .regularExpression)
        .replacingOccurrences(of: "\r\n", with: "", options: .literal)
    let controls = unstyled.unicodeScalars.filter { CharacterSet.controlCharacters.contains($0) }.map(\.value)
    #expect(controls == [])
}

@Test("Only new records append, preserving command, output, gap and failure order across view switches")
func watchOutputContinuity() throws {
    var output = WatchOutput([.init(kind: .step, stepKind: "command", target: "swift test")])
    let saved = output.offset
    let initial = output.replay(after: 0)
    output.append(.init(kind: .say, text: ["Starting…"]))
    output.append(.init(kind: .cut, dropped: 33))
    output.append(.init(kind: .done, ok: false, out: ["résumé", "❌"]))
    output.append(.init(kind: .cap))
    output.append(.init(kind: .over))
    let delta = output.replay(after: saved)
    #expect(initial + delta == output.replay(after: 0))
    #expect(output.replay(after: output.offset).isEmpty)
    let text = try #require(String(data: delta, encoding: .utf8))
    #expect(text.contains("Starting…\r\n… 33 lines skipped\r\nrésumé\r\n❌\r\n\u{1b}[31m"))
    #expect(output.offset == 6)
    #expect(output.id != WatchOutput().id)
}

@Test("A slow reader sees a gap and the newest complete UTF-8 records within both limits")
func watchOutputBounds() throws {
    var output = WatchOutput()
    for i in 0...WatchOutput.recordLimit { output.append(.init(kind: .say, text: ["row \(i)"])) }
    let text = String(decoding: output.replay(after: 0), as: UTF8.self)
    #expect(text.hasPrefix("… 1 earlier record"))
    #expect(!text.contains("row 0\r\n"))
    #expect(output.replay(after: 1) == Data(text.split(separator: "\r\n", maxSplits: 1)[1].utf8))
    let long = String(repeating: "🐚", count: 30_000)
    for _ in 0..<10 { output.append(.init(kind: .say, text: [long])) }
    output.append(.init(kind: .say, text: ["last"]))
    let bytes = output.replay(after: 0)
    #expect(bytes.count <= WatchOutput.byteLimit + 100)
    let retained = try #require(String(data: bytes, encoding: .utf8))
    #expect(retained.hasSuffix("… [shortened]\r\nlast\r\n"))
    #expect(!retained.contains("row "))
}

@Test("Watching and replaying use only the paired window and its cursor, and stop on revocation")
func watchOutputRevocation() async throws {
    let h = try Harness()
    _ = try await h.connect()
    let source = LiveCompanionSource(client: h.client)
    let window = try CompanionDemoFixtures.liveWindow(run: 41)
    await h.mac.set("run.window.read", .result(String(decoding: try JSONEncoder().encode(window), as: UTF8.self)))
    await h.mac.set("run.watch.subscribe", .watch([#"{"k":"say","t":["continued"]}"#]))
    let snapshot = try await source.runWindow(run: 41, cursor: nil)
    var output = WatchOutput(snapshot.window.records ?? [])
    let before = output.offset
    let stream = try await source.watchRun(run: 41, cursor: snapshot.window.cursor)
    var iterator = stream.makeAsyncIterator()
    let record = try #require(try await iterator.next())
    output.append(record)
    #expect(output.replay(after: before) == Data("continued\r\n".utf8))
    #expect(await h.mac.params.last?["cursor"] == window.window.cursor)
    await h.mac.pushStreamZeroError("device_revoked", try #require(h.box.socket))
    await #expect(throws: CompanionConnectionError.refused("device_revoked")) { _ = try await iterator.next() }
    #expect(await h.mac.methods == ["device.hello", "run.window.read", "run.watch.subscribe"])
    #expect(await h.client.isConnected == false)
}

@Test("Terminal chunks use their own record tags, separate from the read-only log")
func terminalRecordVectors() throws {
    struct Vectors: Decodable { let records: [Data] }
    let vectors = try JSONDecoder().decode(Vectors.self, from: repoFixture("companion-terminal.json"))
    #expect(vectors.records.count == CompanionTerminalRecord.allCases.count)
    for (index, bytes) in vectors.records.enumerated() {
        let frame = try CompanionFrame.decode(bytes)
        #expect(frame.type == .chunk)
        #expect(frame.seq == UInt32(index))
        #expect(frame.payload.first == CompanionTerminalRecord.allCases[index].rawValue)
        #expect(try frame.encode() == bytes)
    }
}
