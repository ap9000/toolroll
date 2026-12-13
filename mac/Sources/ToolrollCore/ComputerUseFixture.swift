#if CU_SIGNED_VERIFICATION
import CryptoKit
import Foundation

public func verifyComputerUseFixture() throws {
    let args = CommandLine.arguments
    guard args.count == 6, let peer = UUID(uuidString: args[3]), let launch = UUID(uuidString: args[4]),
          let grant = UUID(uuidString: args[5]) else { throw BridgeError.refused }
    let directory = URL(fileURLWithPath: args[2])
    let key = P256.Signing.PrivateKey()
    let spki = key.publicKey.derRepresentation.base64EncodedString()
    FileHandle.standardOutput.write(Data((spki + "\n").utf8))
    guard readLine() == "ready" else { throw BridgeError.refused }
    let console = try ComputerUseConsole.read(directory.appendingPathComponent("fixture.db").path)
    let mode = args[1]
    let build = ComputerUseCode.build()
    guard (build == nil) == (mode == "adhoc") else { throw BridgeError.refused }
    if mode != "CU12" {
        let refused = try LocalConsoleConnector.withSocket(socketPath: console.path) { fd -> Bool? in
            try console.verify(fd)
            var byte: UInt8 = 0
            return Darwin.read(fd, &byte, 1) == 0
        }
        guard refused == true else { throw BridgeError.refused }
        return
    }

    guard let build else { throw BridgeError.refused }
    var lease: ComputerUseLeaseMirror?
    let login = try ComputerUseCode.login()
    let memory = ComputerUseKey(spki: spki) { try key.signature(for: $0).derRepresentation }
    do {
        let client = ComputerUseConnection { channel, _, _ in channel.lifetime.discard() }
        try client.run(console, peer: peer.uuidString.lowercased(), login: login, build: build,
                       account: "fixture", key: memory) {
            let mirror = ComputerUseLeaseMirror(launchId: launch, grantId: grant, directory: directory)
            lease = mirror
            return mirror
        }
        throw BridgeError.refused
    } catch BridgeError.unavailable {
        guard let lease, !lease.held else { throw BridgeError.refused }
        try lease.stop()
        FileHandle.standardOutput.write(Data("stopped\n".utf8))
    }
}
#endif
