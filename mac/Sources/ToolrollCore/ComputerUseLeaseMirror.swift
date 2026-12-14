import Darwin
import Foundation

final class ComputerUseLeaseMirror {
    private let launchId: UUID
    private let grantId: UUID
    private let directory: URL
    private(set) var held = true
    private var stopped = false

    init(launchId: UUID, grantId: UUID, directory: URL) {
        self.launchId = launchId
        self.grantId = grantId
        self.directory = directory
    }

    func heartbeatLost() throws {
        guard held else { return }
        held = false
        try append(event: "pause", cause: "heartbeat_lost", outcome: "paused")
    }

    func stop() throws {
        guard !stopped else { return }
        held = false
        try append(event: "stop", cause: "stopped", outcome: "revoked")
        stopped = true
    }

    private func append(event: String, cause: String, outcome: String) throws {
        let bytes = try JSONSerialization.data(withJSONObject: [
            "v": "cu.v1", "launchId": launchId.uuidString.lowercased(), "grantId": grantId.uuidString.lowercased(),
            "event": event, "cause": cause, "outcome": outcome
        ]) + Data([10])
        let folder = open(directory.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW_ANY)
        guard folder >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        defer { close(folder) }
        var info = stat()
        guard fstat(folder, &info) == 0, info.st_uid == geteuid(), info.st_mode & 0o077 == 0
        else { throw BridgeError.refused }
        let fd = openat(folder, "computer-use.log", O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        defer { close(fd) }
        guard fstat(fd, &info) == 0, info.st_uid == geteuid(), info.st_mode & S_IFMT == S_IFREG,
              info.st_mode & 0o077 == 0, info.st_nlink == 1 else { throw BridgeError.refused }
        guard bytes.withUnsafeBytes({ Darwin.write(fd, $0.baseAddress, $0.count) }) == bytes.count,
              fsync(fd) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    }
}
