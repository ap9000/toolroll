import Foundation

@MainActor
package final class ComputerUseView {
    package enum Screen {
        case hidden, loading, permissions, picker(String, String, [ComputerUseWindow])
        case consent(ComputerUseWindow, ComputerUseConsent)
        case viewing(String), paused(String, Bool), takeover(String?), preview(Data)
        case ended(String)
    }

    package private(set) var screen = Screen.hidden
    package var present: () -> Void = {}
    private let mac: any ComputerUseMac
    private var channel: ComputerUseChannel?
    private var launch: String?
    private var bundle = ""
    private var purpose = ""
    private var request: Int64 = 0
    private var chosen: ComputerUseWindow?
    private var target: ComputerUseTarget?
    private var expires: Int64 = 0
    private var localExpiry: ContinuousClock.Instant?
    private var maximum = Int64.max
    private var task: Task<Void, Never>?
    func finishPendingRead() async { await task?.value }

    private var monitor: Task<Void, Never>?
    private var ticket = ComputerUseTicket()
    private var resumeRequested = false
    private var waitingSince: ContinuousClock.Instant?
    private var awaitingActive = false
    private var stopped = Set<String>()
    private var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }

    init(mac: any ComputerUseMac) { self.mac = mac }

    private func show(_ next: Screen) {
        screen = next
        present()
    }

    private func discard() {
        ticket.discard()
        task?.cancel()
        task = nil
        ticket = ComputerUseTicket()
        resumeRequested = false
        awaitingActive = false
        waitingSince = nil
    }

    private func clear(_ next: Screen = .hidden) {
        discard()
        monitor?.cancel()
        monitor = nil
        mac.end()
        target = nil
        chosen = nil
        launch = nil
        localExpiry = nil
        maximum = .max
        show(next)
    }

    func disconnected() {
        channel?.lifetime.discard()
        channel = nil
        if target != nil { pause(.lost) }
        else if launch != nil { clear() }
    }

    func reset() {
        if target != nil { stop() }
        channel?.lifetime.discard()
        channel = nil
        clear()
    }

    func receive(_ source: ComputerUseChannel, id: Int64, data: Data) {
        guard source.lifetime.valid else { return }
        channel = source
        guard let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = body["type"] as? String else { source.lifetime.discard(); return }
        let key = body["launchId"] as? String
        switch type {
        case "pick":
            guard launch == nil, let key, UUID(uuidString: key) != nil, body["person"] as? String == source.person,
                  let app = body["bundleId"] as? String, ComputerUseWindow.applications[app] != nil,
                  let text = body["purpose"] as? String else { source.post(["type": "cancel"], reply: id); return }
            launch = key
            request = id
            bundle = app
            purpose = text
            refresh()
        case "consent":
            guard key == launch, let chosen, target == nil, !awaitingActive,
                  let sheet = try? JSONDecoder().decode(ComputerUseConsent.self, from: data),
                  sheet.window == chosen.target, UUID(uuidString: sheet.decisionId) != nil,
                  Set(sheet.durations.keys) == ["launch", "15m"],
                  sheet.accept == "Allow viewing", sheet.cancel == "Cancel", sheet.allowed == "Allowed: view only.",
                  !sheet.notice.isEmpty, !sheet.exposure.isEmpty else {
                source.post(["type": "cancel"], reply: id)
                if target == nil { clear() }
                return
            }
            request = id
            show(.consent(chosen, sheet))
        case "pause":
            guard key == launch, target != nil, let raw = body["reason"] as? String,
                  let cause = ComputerUseCause(rawValue: raw), !cause.revokes else { return }
            pause(cause, message: body["message"] as? String)
        case "stop", "release", "cancel":
            if let key, launch == key {
                if let grant = target?.grantId { stopped.insert(grant) }
                clear(type == "stop" ? .ended(ComputerUseCause.stopped.message) : .hidden)
            }
            if type == "stop" { source.post(["type": "stopped"], reply: id) }
        case "active", "restore", "preview", "screenshot", "ax_tree":
            guard let bytes = try? JSONSerialization.data(withJSONObject: body["target"] ?? [:], options: [.fragmentsAllowed]),
                  let bound = try? JSONDecoder().decode(ComputerUseTarget.self, from: bytes),
                  let grant = bound.grantId, UUID(uuidString: grant) != nil,
                  let key = bound.launchId, UUID(uuidString: key) != nil,
                  let end = body["expiresAt"] as? Int64,
                  bound.uid == geteuid(), bound.sessionId == source.login else { interrupt(.session); return }
            if stopped.contains(grant) || end <= now {
                source.post(["type": "interrupt", "cause": "stopped"])
                if launch == key { clear() }
                return
            }
            if type == "restore" {
                // A cold start has no trusted PID, start time or code hash to compare.
                guard bound == target, end == expires, let chosen, chosen.target == bound.selection else {
                    source.post(["type": "interrupt", "cause": "owner_changed"])
                    clear(.ended(ComputerUseCause.owner.message))
                    return
                }
                pause(.lease)
                return
            }
            guard key == launch, let chosen, bound.selection == chosen.target, end <= maximum,
                  target == nil || (bound == target && end == expires) else { interrupt(.owner); return }
            if type == "active" {
                guard awaitingActive else { interrupt(.focus); return }
                awaitingActive = false
                waitingSince = nil
                expires = end
                target = bound
                guard validate(focus: true) else { return }
                show(.viewing(chosen.app))
                return
            }
            guard target == bound else { interrupt(.owner); return }
            if type == "preview" {
                guard resumeRequested else { interrupt(.focus); return }
                resumeRequested = false
                waitingSince = nil
                request = id
            } else if case .viewing = screen {
                guard task == nil else { interrupt(.focus); return }
            } else {
                source.post(["type": "interrupted", "cause": "focus_changed"], reply: id)
                return
            }
            observe(type, id, chosen, bound)
        default: source.lifetime.discard()
        }
    }

    package func refresh() {
        guard launch != nil, chosen == nil else { return }
        discard()
        guard mac.permitted else { show(.permissions); return }
        show(.loading)
        task = Task {
            do {
                let rows = try await mac.windows(bundle)
                guard !Task.isCancelled else { return }
                let choices = rows.filter {
                    $0.target.bundleId == bundle && $0.target.uid == geteuid() && $0.target.sessionId == channel?.login &&
                    $0.id > 0 && !$0.title.isEmpty && $0.title.utf16.count <= 1024
                }
                show(.picker(ComputerUseWindow.applications[bundle] ?? bundle, purpose, choices))
            } catch {
                if !Task.isCancelled { cancel("Couldn’t load the windows. Check Mac permissions and try again.") }
            }
        }
    }

    package func select(_ window: ComputerUseWindow) {
        guard case let .picker(_, _, choices) = screen, choices.contains(window) else { return }
        do { try mac.validateSelection(window) }
        catch { cancel(ComputerUseCause.owner.message); return }
        task = nil
        chosen = window
        show(.loading)
        channel?.post(["type": "selected", "window": window.target.fields], reply: request)
    }

    package func allow(_ sheet: ComputerUseConsent, duration: String) {
        guard case let .consent(window, current) = screen, current.decisionId == sheet.decisionId,
              current.durations[duration] != nil, current.launchId == launch else { return }
        do { try mac.validateSelection(window) }
        catch { cancel((error as? ComputerUseCause ?? .owner).message); return }
        guard mac.watch(window, event: { [weak self] in self?.event($0) }) else {
            cancel("Stop isn’t available. Check Mac permissions and try again.")
            return
        }
        localExpiry = duration == "15m" ? .now + .seconds(900) : nil
        maximum = duration == "15m" ? now + 900_000 + 3000 : .max
        waitingSince = .now
        awaitingActive = true
        show(.loading)
        channel?.post(["type": "allow", "duration": duration, "decisionId": current.decisionId,
                       "title": window.title], reply: request)
        monitor = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
                guard let self else { return }
                check()
            }
        }
    }

    package func cancel(_ message: String? = nil) {
        if target != nil || awaitingActive { stop(); return }
        if launch != nil {
            if case .loading = screen, chosen != nil { channel?.lifetime.discard() }
            else { channel?.post(["type": "cancel"], reply: request) }
        }
        clear(message.map { .ended($0) } ?? .hidden)
    }

    package func sleep() { event(.sleep) }
    package func stop() { interrupt(.stopped) }
    package func takeOver() { if target != nil { interrupt(.takeover) } }

    package func resume() {
        guard let grant = target?.grantId, channel?.lifetime.valid == true, !awaitingActive else { return }
        switch screen {
        case .paused, .takeover: break
        default: return
        }
        guard !resumeRequested, task == nil, validate(focus: false) else { return }
        waitingSince = .now
        resumeRequested = true
        channel?.post(["type": "resume", "grantId": grant])
    }

    package func handBack() {
        guard case .preview = screen, let target, validate(focus: true) else { return }
        waitingSince = .now
        awaitingActive = true
        show(.loading)
        channel?.post(["type": "continued", "target": target.fields], reply: request)
    }

    func event(_ cause: ComputerUseCause) {
        guard launch != nil else { return }
        if cause.revokes { interrupt(cause); return }
        if awaitingActive {
            interrupt(target == nil ? .stopped : cause)
            return
        }
        if cause == .focus, case .viewing = screen, !validate(focus: true) { return }
        if case .viewing = screen { interrupt(cause) }
        else if cause == .locked || cause == .sleep {
            if target == nil { cancel() } else { interrupt(cause) }
        } else if cause != .input && (resumeRequested || task != nil) {
            interrupt(cause)
        }
    }

    private var expired: Bool {
        expires <= now || localExpiry.map { $0 <= .now } == true
    }

    func check() {
        if let waitingSince, ContinuousClock.now - waitingSince >= .seconds(3) {
            if awaitingActive { stop(); return }
            resumeRequested = false
            self.waitingSince = nil
        }
        guard target != nil else { return }
        if expired { clear(.ended("Viewing ended.")); return }
        if case .viewing = screen { _ = validate(focus: true) }
        else { _ = validate(focus: false) }
    }

    private func validate(focus: Bool) -> Bool {
        guard let chosen, target != nil else { return false }
        guard !expired else { clear(.ended("Viewing ended.")); return false }
        if focus && channel?.lifetime.valid != true { pause(.lost); return false }
        do { try mac.validate(chosen, focus: focus); return true }
        catch { interrupt(error as? ComputerUseCause ?? .owner); return false }
    }

    private func pause(_ cause: ComputerUseCause, message: String? = nil) {
        discard()
        if cause == .takeover { show(.takeover(message)) }
        else { show(.paused(cause.message, channel?.lifetime.valid == true)) }
    }

    private func interrupt(_ cause: ComputerUseCause) {
        let declining: Bool
        if case .preview = screen { declining = cause == .stopped } else { declining = false }
        if cause.revokes || target == nil {
            if let grant = target?.grantId { stopped.insert(grant) }
            clear(.ended(cause.message))
        } else {
            pause(cause)
        }
        if declining { channel?.post(["type": "cancel"], reply: request) }
        else { channel?.post(["type": "interrupt", "cause": cause.rawValue]) }
    }

    private func observe(_ type: String, _ id: Int64, _ window: ComputerUseWindow, _ bound: ComputerUseTarget) {
        let pending = ticket
        task = Task {
            guard pending.valid, validate(focus: true) else { return }
            do {
                var reply: [String: Any] = ["type": type, "target": bound.fields]
                if type == "ax_tree" {
                    reply["nodes"] = try await mac.tree(window)
                } else {
                    let photo = try await mac.photo(window)
                    guard pending.valid else { return }
                    if type == "preview" {
                        guard validate(focus: true) else { return }
                        task = nil
                        show(.preview(photo.png))
                        return
                    }
                    reply["png"] = photo.png.base64EncodedString()
                    reply["w"] = photo.width
                    reply["h"] = photo.height
                }
                await Task.yield()
                guard pending.valid, validate(focus: true) else { return }
                channel?.post(reply, reply: id, ticket: pending)
                task = nil
            } catch {
                if pending.valid { interrupt(error as? ComputerUseCause ?? .focus) }
            }
        }
    }
}
