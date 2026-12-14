import Foundation
import Observation

public enum ComputerUseStatus: String, Sendable {
    case notSetUp = "Not set up"
    case connected = "Connected"
    case paused = "Paused"
    case revoked = "Revoked"

    public var symbol: String {
        switch self {
        case .notSetUp: "circle"
        case .connected: "checkmark.circle.fill"
        case .paused: "pause.circle"
        case .revoked: "nosign"
        }
    }

    public var action: String {
        switch self {
        case .notSetUp, .revoked: "Allow computer use on this Mac"
        case .connected: "Pause"
        case .paused: "Resume"
        }
    }
}

@MainActor @Observable
public final class ComputerUseSession {
    public private(set) var status = ComputerUseStatus.notSetUp
    public private(set) var detail: String?
    public private(set) var busy = false
    public private(set) var demoAvailable = false
    public private(set) var inactive = false
    package let view = ComputerUseView(mac: ComputerUseCapture())
    public let development: Bool
    public static let warning = "Development build: computer use is not protected"

    @ObservationIgnored private var connection: ComputerUseConnection?
    @ObservationIgnored private var registration: String?
    @ObservationIgnored private var revoked: Set<String> = []
    private let worker = DispatchQueue(label: "com.toolroll.mac.computer-use", qos: .utility)

    public init() { development = ComputerUseCode.build() == nil }

    init(development: Bool) { self.development = development }

    public func reset() {
        view.reset()
        stop()
        registration = nil
        demoAvailable = false
        status = .notSetUp
        detail = nil
    }

    private func stop() {
        view.disconnected()
        connection?.cancel()
        connection = nil
        busy = false
    }

    public func pause(reason: String? = nil) {
        guard busy || status == .connected else { return }
        stop()
        if registration != nil && status != .revoked { status = .paused }
        detail = reason
    }

    public func resigned() {
        view.event(.switchUser)
        inactive = true
        demoAvailable = false
        stop()
        if let registration {
            revoked.insert(registration)
            status = .revoked
            detail = nil
        }
    }

    public func becameActive() { inactive = false }

    enum Event: Sendable {
        case ready(String?, Bool), connected, lost, changed, demo, failure(String)
    }

    func receive(_ event: Event) {
        switch event {
        case let .ready(id, valid):
            registration = id
            if let id { status = valid && !revoked.contains(id) ? .paused : .revoked }
            else { status = .notSetUp }
        case .connected:
            busy = false
            status = .connected
            detail = nil
        case .lost:
            status = .paused
            detail = "Connection lost"
        case .changed:
            status = .revoked
            detail = nil
        case .demo:
            demoAvailable = true
        case .failure(let message):
            detail = message
        }
    }

    public func inspect(_ client: ToolrollClient) {
        guard !busy, status != .connected, !inactive else { return }
        begin(client, inspect: true)
    }

    public func perform(_ client: ToolrollClient, signIn: @escaping @MainActor () -> Void) {
        guard !busy, !inactive, !development else { return }
        if status == .connected { pause(); return }
        begin(client, inspect: false, signIn: signIn)
    }

    private func begin(_ client: ToolrollClient, inspect: Bool, signIn: @escaping @MainActor () -> Void = {}) {
        stop()
        busy = true
        if !inspect || status != .paused { detail = nil }
        demoAvailable = false
        let attempt = ComputerUseConnection { [weak self] channel, id, bytes in
            guard let self, self.status == .connected, !self.inactive, !self.development else {
                channel.lifetime.discard()
                return
            }
            self.view.receive(channel, id: id, data: bytes)
        }
        connection = attempt
        let previous = registration
        let allow = !inspect && status != .paused
        Task {
            let credentials = await client.computerUseCredentials()
            guard connection === attempt else { return }
            guard let credentials else {
                stop()
                detail = "Connect to Toolroll on this Mac."
                return
            }
            if allow && !credentials.fullSignIn {
                stop()
                signIn()
                return
            }
            let publish: @Sendable (Event, Bool) -> Void = { [weak self] event, finished in
                DispatchQueue.main.async {
                    guard let self, self.connection === attempt else { return }
                    if finished { self.stop() }
                    self.receive(event)
                }
            }
            worker.async {
                attempt.start(credentials, previous: previous, allow: allow, inspect: inspect, publish: publish)
            }
        }
    }
}
