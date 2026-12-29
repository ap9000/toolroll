import Foundation

/// Tracks active scrolling surfaces without using SwiftUI `@Observable` state, so scroll start and
/// stop never invalidate view hierarchies.
///
/// Updates arriving while any tracked surface is scrolling are coalesced by key and deferred until
/// scrolling returns to idle. Scope switches (changing Mac, account, demo mode, project, or sort
/// order) drop all buffered updates from the old scope immediately so stale state can never land
/// after scrolling stops.
@MainActor
public final class ScrollPauseGate {
    private struct PendingUpdate {
        let scope: String
        let order: UInt64
        let work: @MainActor () -> Void
    }

    private var activeSurfaces: [String: Instant] = [:]
    private var alarmPending = false
    private var retiredVersion: UInt64 = 0
    public private(set) var scope: String
    private var deferred: [String: PendingUpdate] = [:]
    private var acceptedVersions: [String: UInt64] = [:]
    private var nextOrder: UInt64 = 0
    private var listeners: [@MainActor (Bool) -> Void] = []

    public var isScrolling: Bool { !activeSurfaces.isEmpty }
    public var pendingCount: Int { deferred.count }

    typealias Instant = ContinuousClock.Instant
    typealias Wake = @MainActor () -> Void
    private let now: @MainActor () -> Instant
    private let schedule: @MainActor (Instant, @escaping Wake) -> Void

    public convenience init(scope: String = "") {
        self.init(scope: scope, now: { .now }) { deadline, wake in
            Task {
                try? await Task.sleep(until: deadline, clock: .continuous)
                wake()
            }
        }
    }

    init(scope: String = "", now: @escaping @MainActor () -> Instant,
         schedule: @escaping @MainActor (Instant, @escaping Wake) -> Void) {
        self.now = now
        self.schedule = schedule
        self.scope = scope
    }

    public func addListener(_ listener: @escaping @MainActor (Bool) -> Void) {
        listeners.append(listener)
    }

    // Only offset changes renew the deadline. There is one wakeup, even at 120 frames per second.
    public func setScrolling(_ scrolling: Bool, surface: String) {
        let wasScrolling = isScrolling
        if scrolling {
            activeSurfaces[surface] = now() + .milliseconds(250)
            scheduleExpiry()
            if !wasScrolling { notifyListeners(true) }
        } else if activeSurfaces.removeValue(forKey: surface) != nil, !isScrolling {
            releaseAllSurfacesAndFlush()
        }
    }

    private func scheduleExpiry() {
        guard !alarmPending, let deadline = activeSurfaces.values.min() else { return }
        alarmPending = true
        schedule(deadline) { [weak self] in
            guard let self else { return }
            alarmPending = false
            guard isScrolling else { return }
            let time = now()
            activeSurfaces = activeSurfaces.filter { $0.value > time }
            if isScrolling { scheduleExpiry() }
            else { releaseAllSurfacesAndFlush() }
        }
    }

    // Versions come from a single increasing read sequence. Forgetting a key must never
    // allow an old response to overwrite it, even after hundreds of other tasks.
    private func accept(_ version: UInt64, for key: String) -> Bool {
        guard version > (acceptedVersions[key] ?? retiredVersion) else { return false }
        acceptedVersions[key] = version
        if acceptedVersions.count > 256, let oldest = acceptedVersions.min(by: { $0.value < $1.value }) {
            retiredVersion = max(retiredVersion, oldest.value)
            acceptedVersions[oldest.key] = nil
        }
        return true
    }

    public func releaseAllSurfacesAndFlush() {
        activeSurfaces.removeAll()
        flushDeferred()
        notifyListeners(false)
    }

    /// Releases held scroll updates only on a real connection transition into connected state.
    /// An ordinary already-connected refresh must keep scrolling surfaces held while the user drags.
    public func handleConnectionTransition(wasConnected: Bool, isNowConnected: Bool) {
        if !wasConnected && isNowConnected {
            releaseAllSurfacesAndFlush()
        }
    }

    /// Runs `work` immediately when idle, or buffers the latest closure for `key` while scrolling.
    /// Updates tagged with an outdated `scope` or a `version` older than an already accepted update
    /// for `key` are silently dropped.
    public func applyOrDefer(
        key: String,
        scope itemScope: String? = nil,
        version: UInt64? = nil,
        _ work: @escaping @MainActor () -> Void
    ) {
        let targetScope = itemScope ?? scope
        guard targetScope == scope else { return }
        if let version, !accept(version, for: key) { return }
        if !isScrolling {
            deferred.removeValue(forKey: key)
            work()
            return
        }
        nextOrder &+= 1
        deferred[key] = PendingUpdate(scope: targetScope, order: nextOrder, work: work)
    }

    /// Runs an urgent or explicit user-initiated mutation immediately without waiting for scroll
    /// idle, discarding any older deferred update for `clearingKey`. When `version` is provided,
    /// an older read finishing after a newer accepted one is dropped without replacing newer state.
    public func applyImmediately(
        clearingKey key: String? = nil,
        version: UInt64? = nil,
        _ work: @MainActor () -> Void
    ) {
        if let key {
            if let version, !accept(version, for: key) { return }
            deferred.removeValue(forKey: key)
        }
        work()
    }

    /// Shows a failed read unless a newer one already answered. It never retires an older read that can still succeed.
    public func applyFailure(key: String, version: UInt64, _ work: @MainActor () -> Void) {
        guard version > (acceptedVersions[key] ?? retiredVersion) else { return }
        work()
    }

    /// Drops any deferred update for `key` (for example, when an authoritative mutation supersedes it).
    public func dropDeferred(key: String) {
        deferred.removeValue(forKey: key)
    }

    /// Drops all buffered updates immediately on a scope change (Mac switch, account switch, demo
    /// toggle, unpair, project switch, or sort change). Pass `clearSurfaces: true` when the root
    /// scroll hierarchy is being torn down so a mid-scroll switch cannot leave the gate stuck paused.
    public func reset(scope newScope: String, clearSurfaces: Bool = false) {
        let wasScrolling = isScrolling
        scope = newScope
        deferred.removeAll()
        acceptedVersions.removeAll()
        retiredVersion = 0
        if clearSurfaces {
            activeSurfaces.removeAll()
        }
        let nowScrolling = isScrolling
        if wasScrolling != nowScrolling {
            notifyListeners(nowScrolling)
        }
    }

    private func flushDeferred() {
        guard !deferred.isEmpty else { return }
        let activeScope = scope
        let batch = deferred.values
            .filter { $0.scope == activeScope }
            .sorted { $0.order < $1.order }
        deferred.removeAll()
        for item in batch {
            // Re-check scope before each closure in case an earlier closure changed scope.
            guard scope == activeScope else { return }
            item.work()
        }
    }

    private func notifyListeners(_ scrolling: Bool) {
        for listener in listeners {
            listener(scrolling)
        }
    }
}

/// Coalesces bursts of live refresh targets over a short window so one burst produces at most one
/// refresh per dirty target, guarantees single-flight execution with at most one trailing pass,
/// pauses while scrolling, and drops all queued targets immediately on scope reset.
@MainActor
public final class LiveRefreshCoalescer<Target: Hashable & Sendable> {
    public typealias Sleep = @Sendable (Duration) async throws -> Void

    private let window: Duration
    private let sleep: Sleep
    private let onFlush: @MainActor (Set<Target>) async -> Void

    private var pending: Set<Target> = []
    private var paused = false
    private var inFlight = false
    private var timerTask: Task<Void, Never>?
    private var flushTask: Task<Void, Never>?
    private var generation: UInt64 = 0

    public var pendingTargets: Set<Target> { pending }
    public var isPaused: Bool { paused }

    public init(
        window: Duration = .milliseconds(220),
        sleep: @escaping Sleep = { try await Task.sleep(for: $0) },
        onFlush: @escaping @MainActor (Set<Target>) async -> Void
    ) {
        self.window = window
        self.sleep = sleep
        self.onFlush = onFlush
    }

    public func receive(_ target: Target) {
        pending.insert(target)
        guard !paused, !inFlight else { return }
        scheduleTimerIfNeeded()
    }

    public func setPaused(_ isPaused: Bool) {
        guard paused != isPaused else { return }
        paused = isPaused
        if isPaused {
            timerTask?.cancel()
            timerTask = nil
        } else if !pending.isEmpty && !inFlight {
            startFlush()
        }
    }

    /// Cancels pending timers and drops all queued targets immediately (used on Mac/account/project
    /// switches so targets from the previous scope never trigger refreshes in the new scope).
    public func reset() {
        generation &+= 1
        timerTask?.cancel()
        timerTask = nil
        flushTask?.cancel()
        flushTask = nil
        pending.removeAll()
        inFlight = false
    }

    private func scheduleTimerIfNeeded() {
        guard timerTask == nil else { return }
        let gen = generation
        let wait = window
        let sleepFn = sleep
        timerTask = Task { [weak self] in
            do {
                try await sleepFn(wait)
            } catch {
                return
            }
            guard !Task.isCancelled, let self, self.generation == gen else { return }
            self.timerTask = nil
            guard !self.paused, !self.inFlight, !self.pending.isEmpty else { return }
            self.startFlush()
        }
    }

    private func startFlush() {
        guard !inFlight, !paused, !pending.isEmpty else { return }
        timerTask?.cancel()
        timerTask = nil
        let batch = pending
        pending.removeAll()
        inFlight = true
        let gen = generation
        flushTask = Task { [weak self] in
            guard let self else { return }
            await self.onFlush(batch)
            guard self.generation == gen else { return }
            self.inFlight = false
            self.flushTask = nil
            if !self.paused && !self.pending.isEmpty {
                self.scheduleTimerIfNeeded()
            }
        }
    }
}
