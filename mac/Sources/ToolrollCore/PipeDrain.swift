import Foundation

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

    func finish() -> Data {
        handle.readabilityHandler = nil
        lock.lock(); defer { lock.unlock() }
        if !finished {
            finished = true
            data.append(handle.readDataToEndOfFile())
        }
        return data
    }

    func finishText() -> String {
        String(data: finish(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }
}
