import Darwin
import Foundation
import Testing
@testable import ToolrollCore

@Suite("Local console socket reader")
struct ConsoleSocketTests {
    @Test("Reads only one complete bounded line, leaving subsequent replies on the socket")
    func bufferedSocketReadLine() throws {
        var fds: [Int32] = [-1, -1]
        try #require(socketpair(AF_UNIX, SOCK_STREAM, 0, &fds) == 0)
        defer {
            close(fds[0])
            close(fds[1])
        }
        let full = String(repeating: "x", count: 4095)
        let payload = Data(("hello\n" + full + "\nnext\npartial").utf8)
        let written = payload.withUnsafeBytes { Darwin.write(fds[1], $0.baseAddress, $0.count) }
        try #require(written == payload.count)
        try #require(shutdown(fds[1], SHUT_WR) == 0)
        #expect(LocalConsoleConnector.readLine(fd: fds[0]) == "hello")
        #expect(LocalConsoleConnector.readLine(fd: fds[0]) == full)
        #expect(LocalConsoleConnector.readLine(fd: fds[0]) == "next")
        #expect(LocalConsoleConnector.readLine(fd: fds[0]) == nil)
    }
}
