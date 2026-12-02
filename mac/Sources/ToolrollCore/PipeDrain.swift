import Foundation

/// Reads a pipe while its process runs, so a child that writes more than the pipe holds (64 KB) never blocks on a full
/// pipe waiting for a reader that only reads after it exits. Call `finish()` once the process has exited: it takes the
/// rest and hands back everything, in order.
final class PipeDrain: @unchecked Sendable {
    private let lock = NSLock()
    private var data = Data()
    private let handle: FileHandle

    init(_ pipe: Pipe) {
        handle = pipe.fileHandleForReading
        handle.readabilityHandler = { [weak self] readable in
            let chunk = readable.availableData
            guard !chunk.isEmpty else { return }
            self?.append(chunk)
        }
    }

    private func append(_ chunk: Data) {
        lock.lock(); defer { lock.unlock() }
        data.append(chunk)
    }

    /// Everything the process wrote, once it has exited.
    func finish() -> Data {
        handle.readabilityHandler = nil
        let rest = handle.readDataToEndOfFile()
        lock.lock(); defer { lock.unlock() }
        data.append(rest)
        return data
    }

    /// `finish()` as trimmed UTF-8 text.
    func finishText() -> String {
        String(data: finish(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }
}
