import Foundation
import ToolrollCore

@MainActor
final class LiveInvalidations {
    private var reading: [LiveRoomRoute: Task<Void, Never>] = [:]
    private var pending = Set<LiveRoomRoute>()

    @discardableResult
    func request(_ key: LiveRoomRoute, pushed: Bool = true,
                 read: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        if let task = reading[key] {
            if pushed { pending.insert(key) }
            return task
        }
        let task = Task {
            repeat {
                guard !Task.isCancelled else { return }
                pending.remove(key)
                await read()
            } while pending.contains(key)
            if !Task.isCancelled { reading[key] = nil }
        }
        reading[key] = task
        return task
    }

    func reset() {
        for task in reading.values { task.cancel() }
        reading.removeAll()
        pending.removeAll()
    }
}
