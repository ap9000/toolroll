import Foundation

/// Reads a pipe while its process runs, so a child that writes more than the pipe holds (64 KB) never blocks on a full
/// pipe waiting for a reader that only reads after it exits. Call `finish()` once the process has exited: it takes the
/// rest and hands back everything, in order.
///
/// Every read happens under one lock — each callback's read-and-append, and `finish()`'s final read — so a callback
/// already running when `finish()` starts completes first, and none can add bytes after it (Codex review, round 2).
final class PipeDrain: @unchecked Sendable {
    private let lock = NSLock()
    private var data = Data()
    private var finished = false
    private let handle: FileHandle

    init(_ pipe: Pipe) {
        handle = pipe.fileHandleForReading
        handle.readabilityHandler = { [weak self] readable in
            self?.take(from: readable)
        }
    }

    private func take(from readable: FileHandle) {
        lock.lock(); defer { lock.unlock() }
        guard !finished else { return }
        data.append(readable.availableData)
    }

    /// Everything the process wrote, once it has exited.
    func finish() -> Data {
        handle.readabilityHandler = nil
        lock.lock(); defer { lock.unlock() }
        if !finished {
            finished = true
            data.append(handle.readDataToEndOfFile())
        }
        return data
    }

    /// `finish()` as trimmed UTF-8 text.
    func finishText() -> String {
        String(data: finish(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }
}
