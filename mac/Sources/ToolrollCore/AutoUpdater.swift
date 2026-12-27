import Foundation
import Observation

@MainActor
public protocol UpdateDriver: AnyObject {
    var automatic: Bool { get set }
    func start(_ model: AutoUpdater) throws
    func check()
}

@MainActor @Observable
public final class AutoUpdater {
    public enum Phase: Equatable {
        case off, idle, checking, current, available, downloading(Double?), preparing(Double?)
        case ready, restarting, failed(String)
    }

    private enum Action {
        case download(() -> Void), install(() -> Void), retry(() -> Void)
    }

    public static let shared = AutoUpdater()
    #if UPDATE_TRIAL
    public static let releases = Bundle.main.object(forInfoDictionaryKey: "ToolrollUpdateTrial") as? String ?? ""
    #else
    public static let releases = "https://github.com/ap9000/toolroll/releases"
    #endif
    public static let feed = releases + "/latest/download/appcast.xml"
    public static let unchecked = "Couldn’t check for updates."
    static let interrupted = "The update was interrupted."
    static let unverified = "Couldn’t verify the update. Nothing was installed."

    public let installed: String
    public private(set) var phase: Phase = .off
    public private(set) var version = ""
    public private(set) var notes: [String] = []
    public private(set) var automatic = false
    public private(set) var newerService: String?
    @ObservationIgnored private var driver: UpdateDriver?
    @ObservationIgnored private var pending: Action?
    @ObservationIgnored private var cancelSession: (() -> Void)?
    @ObservationIgnored private var requestedQuit = false

    public init(installed: String = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "") {
        self.installed = installed
    }

    public func start(_ driver: UpdateDriver?) {
        guard self.driver == nil, let driver, (try? driver.start(self)) != nil else { return }
        self.driver = driver
        automatic = driver.automatic
        if phase == .off { phase = .idle }
    }

    public func setAutomatic(_ value: Bool) {
        driver?.automatic = value
        automatic = driver?.automatic ?? false
    }

    public func check() {
        switch phase {
        case .idle, .current, .failed:
            finish(.checking)
            driver?.check()
        default: break
        }
    }

    public func connected(to service: String?) {
        guard let service, Self.valid(service), Self.valid(installed),
              installed.compare(service, options: .numeric) == .orderedAscending else {
            newerService = nil
            return
        }
        newerService = service
    }

    public func download() {
        guard phase == .available, case .download(let action) = pending else { return }
        cancelSession = nil
        pending = nil
        phase = .downloading(nil)
        action()
    }

    public func restart() {
        guard phase == .ready, let pending else { return }
        switch pending {
        case .install(let action):
            requestedQuit = true
            self.pending = nil
            phase = .restarting
            action()
        case .retry(let action): action()
        case .download: break
        }
    }

    public func cancelledQuit() {
        if phase == .restarting { phase = .failed("The restart was cancelled.") }
    }

    @discardableResult
    public func offer(_ target: String, url: String?, signed: Bool, text: String?,
                      dismiss: (() -> Void)? = nil, download: @escaping () -> Void) -> Bool {
        switch phase {
        case .off: return false
        case .idle, .current, .failed, .checking: break
        default: unexpected(); return false
        }
        guard signed, Self.valid(installed), Self.valid(target),
              url == "\(Self.releases)/download/v\(target)/Toolroll-\(target)-macos.dmg",
              installed.compare(target, options: .numeric) == .orderedAscending else {
            fail(Self.unverified)
            return false
        }
        finish(.available)
        version = target
        notes = (text ?? "").split(whereSeparator: \.isNewline).map(String.init)
        cancelSession = dismiss
        pending = .download(download)
        return true
    }

    public func resumeInstallation(_ install: @escaping () -> Void) {
        guard phase == .available else { interrupted(); return }
        stage(install)
    }

    public func beganTransfer(checking: Bool, cancel: @escaping () -> Void) {
        let expected: Bool = switch phase {
        case .checking: checking
        case .downloading: !checking
        default: false
        }
        if expected, cancelSession == nil {
            cancelSession = cancel
            return
        }
        unexpected()
        cancel()
    }

    public func receivingDownload() -> Bool {
        guard case .downloading = phase, cancelSession != nil else { unexpected(); return false }
        return true
    }

    public func progress(_ fraction: Double?, preparing: Bool = false) {
        if let fraction, !fraction.isFinite || !(0...1).contains(fraction) { unexpected(); return }
        switch phase {
        case .downloading:
            if preparing { cancelSession = nil }
            phase = preparing ? .preparing(fraction) : .downloading(fraction)
        case .preparing where preparing: phase = .preparing(fraction)
        default: unexpected()
        }
    }

    public func ready(_ install: @escaping () -> Void) -> Bool {
        switch phase {
        case .downloading, .preparing, .restarting:
            stage(install)
            return true
        default:
            unexpected()
            return false
        }
    }

    public func retryTermination(_ retry: @escaping () -> Void) {
        guard requestedQuit else { unexpected(); return }
        pending = .retry(retry)
        phase = .ready
    }

    public func noUpdate(problem: String? = nil) {
        guard phase == .checking else { unexpected(); return }
        finish(problem.map(Phase.failed) ?? .current)
    }

    public func unexpected() {
        switch phase {
        case .off, .failed, .ready: return
        default:
            let dismiss = cancelSession
            fail(Self.interrupted)
            dismiss?()
        }
    }

    public func interrupted() {
        switch phase {
        case .off, .current, .idle: return
        case .failed: requestedQuit = false
        default: fail(Self.interrupted)
        }
    }

    public func fail(_ message: String? = nil) {
        let words: String
        switch phase {
        case .off, .idle, .current, .failed: return
        case .checking: words = Self.unchecked
        case .downloading: words = "Couldn’t download the update."
        case .preparing: words = Self.unverified
        default: words = "Couldn’t install the update."
        }
        finish(.failed(message ?? words))
    }

    private func stage(_ install: @escaping () -> Void) {
        cancelSession = nil
        requestedQuit = false
        phase = .ready
        pending = .install(install)
    }

    private func finish(_ next: Phase) {
        cancelSession = nil
        pending = nil
        requestedQuit = false
        version = ""
        notes = []
        phase = next
    }

    private static func valid(_ version: String) -> Bool {
        version.wholeMatch(of: /(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)/) != nil
    }

    public var status: String? {
        switch phase {
        case .off: "This copy doesn’t update itself."
        case .idle: nil
        case .checking: "Checking for updates…"
        case .current: "Up to date"
        case .available: "\(version) is available"
        case .downloading: "Downloading \(version)"
        case .preparing: "Preparing \(version)"
        case .ready: "\(version) installs when you restart or quit"
        case .restarting: "Restarting…"
        case .failed(let message): message
        }
    }

    public var mismatch: String? {
        guard let newerService else { return nil }
        let fact = "This app is older than the Toolroll it’s connected to (\(newerService))."
        switch phase {
        case .off: return fact + " Build and install the app again."
        case .current: return fact + " Its Mac download isn’t out yet."
        default: return fact
        }
    }

    public var hasUpdate: Bool { phase == .available || phase == .ready }

    public var menuTitle: String {
        switch phase {
        case .available: "Update to \(version)…"
        case .ready: "Restart to Update…"
        default: phase == .off ? "This App Is Out of Date…" : "Check for Updates…"
        }
    }
}
