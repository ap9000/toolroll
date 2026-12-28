import Foundation
import Observation

@MainActor
public final class LiveShelfFeed: Observable {
    private let registrar = ObservationRegistrar()
    private var snapshot: LiveShelfModel?
    private var reading: Task<Void, Never>?
    private var changed = false

    public init() {}

    // Filling the cache during a view read must not publish a second view update.
    public func model(_ build: () -> LiveShelfModel) -> LiveShelfModel {
        registrar.access(self, keyPath: \.snapshot)
        if let snapshot { return snapshot }
        let value = withObservationTracking(build) { [weak self] in
            MainActor.assumeIsolated { self?.invalidate() }
        }
        snapshot = value
        return value
    }

    // Every screen joins this read. A push during it needs one last read for facts that arrived in flight.
    @discardableResult
    public func request(pushed: Bool = false, _ read: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        if let reading {
            if pushed { changed = true }
            return reading
        }
        let task = Task {
            repeat {
                await Task.yield()
                guard !Task.isCancelled else { return }
                changed = false
                await read()
            } while changed
            if !Task.isCancelled { reading = nil }
        }
        reading = task
        return task
    }

    private func invalidate() {
        registrar.withMutation(of: self, keyPath: \.snapshot) { snapshot = nil }
    }

    public func reset() {
        invalidate()
        reading?.cancel()
        reading = nil
    }
}
