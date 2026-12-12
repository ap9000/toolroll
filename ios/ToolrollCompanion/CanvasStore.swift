import Observation
import SwiftUI
import ToolrollCompanionCore
import UIKit

// MARK: - Reads through the app's connection

/// Whether the paired Mac answers the Canvas reads.
enum CanvasSupport: Equatable {
    case yes
    /// Connected, and the Mac's hello didn't say `canvas.v1`: it needs an update.
    case macTooOld
    /// Not connected yet (the hello hasn't said either way).
    case unknown
}

extension CompanionAppState {
    var canvasSupport: CanvasSupport {
        if usesDemoData { return .yes }
        guard let features = macFeatures else { return .unknown }
        return CanvasFeature.supported(features) ? .yes : .macTooOld
    }

    var canDropCanvasPin: Bool {
        usesDemoData || CanvasFeature.supportsCapturePins(macFeatures)
    }

    /// Existing pins and remote capture remain available with canvas.v2.
    var canWriteCanvas: Bool {
        if usesDemoData { return true }
        return CanvasFeature.supportsWrites(macFeatures)
    }

    /// Where this pairing's Canvas images are cached on the phone (nil in the demo: nothing is written).
    var canvasCacheScope: String? {
        guard !usesDemoData, let record = pairedRecord else { return nil }
        return "\(record.machineId)\u{0}\(record.deviceId)"
    }

    /// One Canvas read: the demo's, or the Mac's over the live session (reconnecting once if it closed).
    func canvasFetch<T: Sendable>(_ read: @escaping @Sendable (any CanvasDataSource) async throws -> T) async throws -> T {
        if usesDemoData { return try await read(DemoCanvasSource.shared) }
        // Over the Mac on screen's own link, only while it stays on screen.
        return try await canvasRead(read)
    }
}

/// At most two image reads at once: each answer is held against the phone's 1 MiB budget on the Mac.
actor CanvasImageGate {
    private var running = 0
    private var waiting: [CheckedContinuation<Void, Never>] = []
    private let limit: Int

    init(limit: Int = 2) { self.limit = limit }

    func enter() async {
        if running < limit {
            running += 1
            return
        }
        await withCheckedContinuation { waiting.append($0) }
    }

    func leave() {
        if waiting.isEmpty {
            running -= 1
        } else {
            waiting.removeFirst().resume()
        }
    }
}

// MARK: - The Canvas sheet's state

/// What the Canvas sheet has read: projects, each project's listing and pins, and images (memory, then the disk cache,
/// then the Mac). Made per sheet; dropped when it closes.
///
/// Everything it holds belongs to one session of the app (`CompanionAppState.canvasSession`: this pairing, connected
/// or not, demo or not), fixed when the store is made. When that changes — the phone was removed, refused, paired
/// again, or the demo began or ended — the store is retired for good (`retire()`): it drops every listing, pin and image,
/// never reports current again, and no read begun before (its `CanvasResultGate`, and the disk cache's own ticket) can
/// bring any of it back. A new session gets a new store.
@MainActor
@Observable
final class CanvasStore {
    let appState: CompanionAppState
    private(set) var projects = Loadable<[CanvasProject]>()
    private(set) var listings: [String: Loadable<CanvasListing>] = [:]
    private(set) var pins: [String: Loadable<CanvasPins>] = [:]
    // Only receipts created in this sheet. Published reads never bring back private drafts.
    private var drafts: [String: [CanvasPin]] = [:]
    private(set) var captures: [String: CanvasCaptureStatus] = [:]
    private(set) var captureErrors: [String: String] = [:]
    @ObservationIgnored private var capturePollers: [String: Task<Void, Never>] = [:]
    /// Retired for good: views showing anything of it clear it and close.
    private(set) var isRetired = false
    @ObservationIgnored private let gate = CanvasImageGate()
    @ObservationIgnored private let results = CanvasResultGate()
    @ObservationIgnored private let memory = NSCache<NSString, UIImage>()
    @ObservationIgnored private let disk = CanvasImageCache.shared
    @ObservationIgnored private let session: String
    @ObservationIgnored private var demoData: [String: Data] = [:]

    init(appState: CompanionAppState) {
        self.appState = appState
        session = appState.canvasSession
        memory.totalCostLimit = 48 * 1024 * 1024
    }

    /// Not retired, and the app is still in the session this store was made for.
    var isCurrent: Bool { !isRetired && !results.isRetired && session == appState.canvasSession }

    /// Retires the store for good: everything read so far is dropped, reads still under way land nowhere, and it never
    /// reports current again (the session it was made for is over).
    func retire() {
        results.retire()
        isRetired = true
        for task in capturePollers.values { task.cancel() }
        capturePollers = [:]
        projects = Loadable()
        listings = [:]
        pins = [:]
        drafts = [:]
        captures = [:]
        captureErrors = [:]
        memory.removeAllObjects()
        demoData = [:]
    }

    /// A ticket for one read, or nil when the store's session is over (the read isn't started).
    private func begin() -> UInt64? {
        guard isCurrent else { if !isRetired { retire() }; return nil }
        return results.begin()
    }

    /// The read's result may land: the store wasn't retired and its session is still the app's.
    private func lands(_ ticket: UInt64) -> Bool {
        guard isCurrent else { if !isRetired { retire() }; return false }
        return results.isCurrent(ticket)
    }

    func listing(_ project: String) -> Loadable<CanvasListing> { isCurrent ? listings[project] ?? Loadable() : Loadable() }
    func pinList(_ project: String) -> Loadable<CanvasPins> { isCurrent ? pins[project] ?? Loadable() : Loadable() }
    func captureStatus(_ project: String) -> CanvasCaptureStatus? { isCurrent ? captures[project] : nil }
    func captureError(_ project: String) -> String? { isCurrent ? captureErrors[project] : nil }

    func pins(project: String, screen: String) -> [CanvasPin] {
        guard isCurrent else { return [] }
        let published = pins[project]?.value?.pins ?? []
        return (published + (drafts[project] ?? [])).filter { $0.screen == screen }
    }

    func isDraft(_ pin: CanvasPin, project: String) -> Bool {
        drafts[project]?.contains { $0.id == pin.id } == true
    }

    func loadProjects(quiet: Bool = false) async {
        guard let ticket = begin() else { return }
        if !quiet || projects.value == nil { projects.phase = .loading }
        do {
            let read = try await appState.canvasFetch { try await $0.projects() }
            guard lands(ticket) else { return }
            projects = Loadable(value: read.projects, phase: .loaded)
        } catch {
            guard lands(ticket) else { return }
            projects.phase = Self.failure(error, keeping: projects.value != nil)
        }
    }

    func loadProject(_ project: String, quiet: Bool = false) async {
        guard let ticket = begin() else { return }
        if !quiet || listings[project]?.value == nil { listings[project, default: Loadable()].phase = .loading }
        async let listing = appState.canvasFetch { try await $0.listing(project: project) }
        async let pinRead = appState.canvasFetch { try await $0.pins(project: project, screen: nil) }
        do {
            let value = try await listing
            if lands(ticket) { listings[project] = Loadable(value: value, phase: .loaded) }
        } catch {
            if lands(ticket) { listings[project]?.phase = Self.failure(error, keeping: listings[project]?.value != nil) }
        }
        do {
            let value = try await pinRead
            if lands(ticket) {
                let published = Set(value.pins.map(\.id))
                drafts[project]?.removeAll { published.contains($0.id) }
                pins[project] = Loadable(value: value, phase: .loaded)
            }
        } catch {
            if lands(ticket) { pins[project, default: Loadable()].phase = Self.failure(error, keeping: pins[project]?.value != nil) }
        }
    }

    // MARK: Pin writes

    func createPin(
        project: String,
        screen: String,
        variant: CanvasVariant,
        key: String,
        idempotencyKey: String,
        kind: CanvasPinKind,
        body: String,
        x: Double,
        y: Double,
        createTask: Bool
    ) async throws -> CanvasPinActionResult {
        guard appState.canDropCanvasPin, let ticket = begin() else { throw CancellationError() }
        let result = try await appState.canvasFetch {
            try await $0.createPin(project: project, screen: screen, variant: variant, key: key, idempotencyKey: idempotencyKey, kind: kind, body: body, x: x, y: y, createTask: createTask)
        }
        guard lands(ticket) else { throw CancellationError() }
        if let pin = result.pin {
            if createTask { upsertLocalPin(pin, project: project) }
            else if !isDraft(pin, project: project) { drafts[project, default: []].append(pin) }
        }
        Task { await self.loadProject(project, quiet: true) }
        return result
    }

    func createTaskFromPin(project: String, pin: String) async throws -> CanvasPinActionResult {
        guard let ticket = begin() else { throw CancellationError() }
        let result = try await appState.canvasFetch {
            try await $0.createTaskFromPin(project: project, pin: pin)
        }
        guard lands(ticket) else { throw CancellationError() }
        if let updated = result.pin { upsertLocalPin(updated, project: project) }
        Task { await self.loadProject(project, quiet: true) }
        return result
    }

    func setPinStatus(project: String, pin: String, status: String) async throws -> CanvasPinActionResult {
        guard let ticket = begin() else { throw CancellationError() }
        let result = try await appState.canvasFetch {
            try await $0.setPinStatus(project: project, pin: pin, status: status)
        }
        guard lands(ticket) else { throw CancellationError() }
        if let updated = result.pin { upsertLocalPin(updated, project: project) }
        Task { await self.loadProject(project, quiet: true) }
        return result
    }

    private func upsertLocalPin(_ pin: CanvasPin, project: String) {
        drafts[project]?.removeAll { $0.id == pin.id }
        if let existing = pins[project]?.value {
            var next = existing.pins
            if let idx = next.firstIndex(where: { $0.id == pin.id }) {
                next[idx] = pin
            } else {
                next.append(pin)
            }
            pins[project] = Loadable(value: CanvasPins(project: existing.project, pins: next, more: existing.more), phase: .loaded)
        }
    }

    private static func failure(_ error: Error, keeping: Bool) -> LoadPhase {
        if error is CancellationError { return keeping ? .loaded : .idle }
        if let rpc = error as? CompanionRPCError, rpc.code == "route_not_allowed" { return .failed("Update Toolroll on your Mac to see the Canvas.") }
        if let rpc = error as? CompanionRPCError, rpc.code == "busy" { return .failed("Your Mac is busy. Pull to try again.") }
        return .failed(loadFailureMessage(error))
    }

    // MARK: Remote Capture (canvas.v2)

    func loadCaptureStatus(_ project: String) async {
        guard appState.canWriteCanvas, let ticket = begin() else { return }
        do {
            let answer = try await appState.canvasFetch { try await $0.captureStatus(project: project) }
            guard lands(ticket) else { return }
            captures[project] = answer.status
            if answer.status.state == .running {
                startPollingCapture(project)
            }
        } catch {
            // Older Mac or offline: capture status stays optional.
        }
    }

    func startCapture(project: String, target: String = "all", surface: String? = nil) async {
        guard let ticket = begin() else { return }
        captureErrors[project] = nil
        captures[project] = CanvasCaptureStatus(
            project: project, state: .running, progress: "Starting capture on your Mac…",
            capabilities: captures[project]?.capabilities ?? CanvasCaptureCapabilities(web: true, app: [])
        )
        do {
            let answer = try await appState.canvasFetch { try await $0.startCapture(project: project, target: target, surface: surface) }
            guard lands(ticket) else { return }
            captures[project] = answer.status
            if answer.status.state == .running {
                startPollingCapture(project)
            } else if answer.status.state == .done {
                await loadProject(project, quiet: true)
                await loadProjects(quiet: true)
            }
        } catch {
            guard lands(ticket) else { return }
            captureErrors[project] = loadFailureMessage(error)
            captures[project] = CanvasCaptureStatus(
                project: project, state: .failed, error: loadFailureMessage(error),
                capabilities: captures[project]?.capabilities ?? CanvasCaptureCapabilities(web: false, app: [])
            )
        }
    }

    private func startPollingCapture(_ project: String) {
        capturePollers[project]?.cancel()
        capturePollers[project] = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1.5))
                guard let self, self.isCurrent, !Task.isCancelled else { return }
                guard let ticket = self.begin() else { return }
                do {
                    let answer = try await self.appState.canvasFetch { try await $0.captureStatus(project: project) }
                    guard self.lands(ticket) else { return }
                    self.captures[project] = answer.status
                    if answer.status.state != .running {
                        if answer.status.state == .done {
                            await self.loadProject(project, quiet: true)
                            await self.loadProjects(quiet: true)
                        }
                        self.capturePollers[project] = nil
                        return
                    }
                } catch {
                    // Transient poll failure: keep polling while connected; stop if retired.
                    if !self.isCurrent { return }
                }
            }
        }
    }

    // MARK: Images

    func cachedImage(key: String, kind: CanvasImageCache.Kind) -> UIImage? {
        guard isCurrent else { return nil }
        return memory.object(forKey: "\(kind.rawValue):\(key)" as NSString)
    }

    /// A thumbnail: memory, disk, then the Mac.
    func thumbnail(project: String, screen: String, variant: CanvasScreenVariant) async throws -> UIImage {
        try await image(project: project, screen: screen, variant: variant, kind: .thumb)
    }

    /// The whole capture: memory, disk, then the Mac in pieces.
    func fullImage(project: String, screen: String, variant: CanvasScreenVariant) async throws -> UIImage {
        try await image(project: project, screen: screen, variant: variant, kind: .full)
    }

    private func image(project: String, screen: String, variant: CanvasScreenVariant, kind: CanvasImageCache.Kind) async throws -> UIImage {
        guard let ticket = begin() else { throw CancellationError() }
        let diskTicket = disk.ticket()
        let memoryKey = "\(kind.rawValue):\(variant.key)" as NSString
        if let hit = memory.object(forKey: memoryKey) { return hit }
        let scope = appState.canvasCacheScope
        if let scope, let saved = disk.load(scope: scope, project: project, key: variant.key, kind: kind), let image = UIImage(data: saved.data) {
            guard lands(ticket) else { throw CancellationError() }
            memory.setObject(image, forKey: memoryKey, cost: saved.data.count)
            return image
        }
        await gate.enter()
        let read: CanvasImageData
        do {
            read = try await appState.canvasFetch { source in
                kind == .thumb
                    ? try await source.thumbnail(project: project, screen: screen, variant: variant.variant, key: variant.key)
                    : try await source.image(project: project, screen: screen, variant: variant.variant, key: variant.key)
            }
            await gate.leave()
        } catch {
            await gate.leave()
            throw error
        }
        // A result that comes back after the session changed is dropped: never shown, never cached in memory or on disk.
        guard lands(ticket) else { throw CancellationError() }
        guard CanvasImageData.isImage(read.data), let image = UIImage(data: read.data) else { throw CanvasImageError.malformed }
        memory.setObject(image, forKey: memoryKey, cost: read.data.count)
        if let scope {
            disk.save(CanvasImageData(key: variant.key, data: read.data), scope: scope, project: project, kind: kind, ticket: diskTicket)
        } else if kind == .full {
            demoData[variant.key] = read.data
        }
        return image
    }
}

// MARK: - Plain words

enum CanvasWords {
    static func captured(_ iso: String?, now: Date = Date()) -> String? {
        guard let date = RelativeTime.date(iso) else { return nil }
        return "Captured \(RelativeTime.ago(date, now: now))"
    }

    static func shortCommit(_ commit: String?) -> String? {
        guard let commit, !commit.isEmpty else { return nil }
        return String(commit.prefix(7))
    }

    static func taskStatus(_ status: String?) -> String? {
        switch status {
        case "queued": return "Queued"
        case "needs-you": return "Needs you"
        case "building": return "Building"
        case "ready": return "Ready"
        case "done": return "Done"
        case "failed": return "Failed"
        case "stopped": return "Stopped"
        default: return nil
        }
    }
}
