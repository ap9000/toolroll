import Foundation
import Testing
@testable import ToolrollCore

@Suite("Pipe drain")
struct PipeDrainTests {
    @Test("A child that writes far more than a pipe holds still finishes, and every byte is read")
    func largeOutputFinishes() async throws {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sh")
        // About 300 KB on each stream: several times a pipe's buffer.
        proc.arguments = ["-c", "i=0; while [ $i -lt 3000 ]; do printf '%0100d\\n' $i; printf '%0100d\\n' $i >&2; i=$((i+1)); done"]
        let outPipe = Pipe(), errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe
        let outDrain = PipeDrain(outPipe), errDrain = PipeDrain(errPipe)
        try proc.run()
        proc.waitUntilExit()
        #expect(proc.terminationStatus == 0)
        #expect(outDrain.finish().count == 3000 * 101)
        #expect(errDrain.finish().count == 3000 * 101)
    }
}
