import Foundation

@MainActor
public final class CompanionReadFlights<Key: Hashable, Revision: Equatable> {
    private final class Flight {
        var revision: Revision
        var pending: (@MainActor () async -> Bool)?
        var task: Task<Bool, Never>?

        init(_ revision: Revision) { self.revision = revision }
    }

    private var flights: [Key: Flight] = [:]

    public init() {}

    public func request(_ key: Key, revision: Revision, read: @escaping @MainActor () async -> Bool) -> Task<Bool, Never> {
        if let running = flights[key], let task = running.task {
            if running.revision != revision {
                running.revision = revision
                running.pending = read
            }
            return task
        }
        let flight = Flight(revision)
        flights[key] = flight
        let task = Task {
            defer { flights[key] = nil }
            var result = await read()
            while let next = flight.pending {
                flight.pending = nil
                result = await next()
            }
            return result
        }
        flight.task = task
        return task
    }
}
