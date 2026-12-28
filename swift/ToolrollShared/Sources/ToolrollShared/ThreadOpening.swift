@MainActor
public final class ThreadOpening {
    private var sent: String?
    private var attempted: String?
    private var failedAt: Int?
    private var sending: Task<Void, Never>?

    public init() {}

    @discardableResult
    public func update(_ opening: String?, refresh: Int = 0, send: @escaping @MainActor () async throws -> Void) -> Task<Void, Never>? {
        let revision = opening?.split(separator: "|").prefix(2).joined(separator: "|")
        guard attempted != revision || (failedAt != nil && failedAt != refresh) else { return sending }
        failedAt = nil
        sending?.cancel()
        sending = nil
        attempted = revision
        guard let revision, sent != revision else { return nil }
        sending = Task { [weak self] in
            for _ in 0..<2 {
                guard !Task.isCancelled else { return }
                do {
                    try await send()
                    if !Task.isCancelled { self?.sent = revision }
                    return
                } catch {
                    await Task.yield()
                }
            }
            if !Task.isCancelled { self?.failedAt = refresh }
        }
        return sending
    }
}

@MainActor
public final class LiveRead {
    private var pending: (@MainActor () async -> Void)?
    private var reading: Task<Void, Never>?

    public init() {}

    @discardableResult
    public func request(_ read: @escaping @MainActor () async -> Void) -> Task<Void, Never> {
        pending = read
        if let reading { return reading }
        let task = Task {
            while let next = pending {
                pending = nil
                await next()
            }
            reading = nil
        }
        reading = task
        return task
    }
}
