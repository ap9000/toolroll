import Foundation
import Testing
@testable import ToolrollShared

@Test("Ordered replay and live bytes share parser state and honor both renderer watermarks")
func terminalOutputOrdering() async {
    let output = TerminalOutputPipeline()
    let bytes = Data("start🙂\u{1b}]52;c;private\u{7}\u{1b}[?2004hend".utf8)
    var reference = TerminalOutputFilter()
    let expected = reference.filter(bytes)
    for byte in bytes.dropLast(5) { await output.appendReplay(Data([byte])) }
    let replay = await output.finishReplay()
    #expect(!replay.modes.atTextBoundary)
    var rendered = replay.bytes
    for byte in bytes.suffix(5) { rendered.append(await output.live(Data([byte])).bytes) }
    #expect(rendered == expected)
    #expect(await output.live(Data()).modes.bracketedPaste)
    #expect(await TerminalOutputPipeline.admit(1, pending: { 512 * 1024 - 1 }, barrier: { false }))
    #expect(await !TerminalOutputPipeline.admit(1, pending: { 512 * 1024 }, barrier: { false }))
    for remaining in [128 * 1024, 128 * 1024 + 1] {
        let accepted = await TerminalOutputPipeline.admit(400 * 1024, pending: { remaining }, barrier: {
            #expect(!Thread.isMainThread)
            return true
        })
        #expect(accepted == (remaining == 128 * 1024))
    }
}
