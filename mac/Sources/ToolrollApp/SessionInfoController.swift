import Foundation
import Observation
import ToolrollCore
import class ToolrollShared.LiveShelfFeed
import struct ToolrollShared.SessionInfo

@MainActor @Observable
final class SessionInfoController {
    struct Reading {
        let info: SessionInfo
        let received: Date
    }

    enum Problem: Equatable { case offline, signedOut, missing, invalid }

    private(set) var target: SessionInfoTarget?
    private(set) var reading: Reading?
    private(set) var problem: Problem?
    private(set) var refreshing = false
    private let feed = LiveShelfFeed()
    private let now: () -> Date
    @ObservationIgnored private var load: (@MainActor () async throws -> SessionInfo)?
    @ObservationIgnored private var dirty = false
    @ObservationIgnored private var scrolling = false

    init(now: @escaping () -> Date = { .now }) {
        self.now = now
    }

    func close() {
        feed.reset()
        target = nil
        reading = nil
        problem = nil
        load = nil
        refreshing = false
        dirty = false
        scrolling = false
    }

    @discardableResult
    func open(_ target: SessionInfoTarget, load: @escaping @MainActor () async throws -> SessionInfo) -> Task<Void, Never>? {
        close()
        self.target = target
        self.load = load
        return refresh()
    }

    func connectionChanged(_ connected: Bool) {
        guard target != nil else { return }
        if connected { refresh(pushed: true); return }
        feed.reset()
        refreshing = false
        dirty = false
        if problem == nil { problem = .offline }
    }

    @discardableResult
    func setScrolling(_ active: Bool) -> Task<Void, Never>? {
        scrolling = active
        return !active && dirty ? refresh(pushed: true) : nil
    }

    @discardableResult
    func receive(_ signal: LiveSignal, task: String?) -> Task<Void, Never>? {
        guard let target else { return nil }
        let live = reading?.info.live == true
        switch LiveRoomRoute.of(signal) {
        case .run(let id) where target == .run(id): break
        case .directChat(let id) where target == .directChat(id): break
        case .task(let id) where id == task:
            guard case .run = target else { return nil }
        case .fleet where live:
            guard case .run = target else { return nil }
        case .everything: break
        default:
            guard signal == .tick && live else { return nil }
        }
        if case .gone = signal {
            feed.reset()
            reading = nil
        } else if scrolling {
            dirty = true
            return nil
        }
        return refresh(pushed: true)
    }

    @discardableResult
    func refresh(pushed: Bool = false) -> Task<Void, Never>? {
        guard let load else { return nil }
        dirty = false
        refreshing = true
        return feed.request(pushed: pushed) { [weak self] in
            guard let self else { return }
            do {
                let info = try await load()
                guard !Task.isCancelled else { return }
                if scrolling && reading != nil {
                    dirty = true
                } else {
                    reading = Reading(info: info, received: now())
                    problem = nil
                }
            } catch {
                guard !Task.isCancelled else { return }
                switch error {
                case ToolrollClientError.unreachable: problem = .offline
                case ToolrollClientError.unauthenticated: problem = .signedOut
                case ToolrollClientError.httpStatus(403, _), ToolrollClientError.httpStatus(404, _): problem = .missing
                default: problem = .invalid
                }
                if problem != .offline { reading = nil }
            }
            refreshing = false
        }
    }
}
