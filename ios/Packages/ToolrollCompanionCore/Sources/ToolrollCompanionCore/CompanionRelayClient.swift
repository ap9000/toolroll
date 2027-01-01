import CryptoKit
import Foundation

// MARK: - Errors

/// A typed RPC failure: the ERROR frame's `{ code, message }`.
public struct CompanionRPCError: Error, Equatable, Sendable {
    public let code: String
    public let message: String

    public init(code: String, message: String) {
        self.code = code
        self.message = message
    }

    public static let notFound = "not_found"
    public static let invalidCursor = "invalid_cursor"
    public static let deadlineExceeded = "deadline_exceeded"
    public static let responseTooLarge = "response_too_large"
    public static let invalidResponse = "invalid_response"
}

/// Set once, read from another task.
private final class SentFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var flag = false
    var value: Bool { lock.withLock { flag } }
    func set() { lock.withLock { flag = true } }
}

// MARK: - Socket

/// One WebSocket carrying Noise messages as binary frames. Abstracted so the client can be tested in memory.
///
/// A refused upgrade throws `CompanionRelayRefusal` (status, `Toolroll-Relay-Error`, `Date`, `Retry-After`); a network
/// failure `CompanionConnectionError.unreachable(.generic)`; a close `CompanionConnectionError.closed`.
public protocol CompanionSocket: AnyObject, Sendable {
    func ready() async throws
    func send(_ data: Data) async throws
    func receive() async throws -> Data
    func close()
}

extension CompanionSocket {
    // In-memory and already-open sockets need no upgrade.
    public func ready() async throws {}
}

public typealias CompanionSocketFactory = @Sendable (URLRequest) -> any CompanionSocket

/// Waits for a duration (injected so tests drive every timer by hand).
public typealias CompanionSleep = @Sendable (Duration) async throws -> Void
/// This iPhone's clock (injected for the token time window tests).
public typealias CompanionNow = @Sendable () -> Date

/// `URLSessionWebSocketTask` as a `CompanionSocket`.
public final class URLSessionCompanionSocket: CompanionSocket, @unchecked Sendable {
    private let task: URLSessionWebSocketTask

    public init(request: URLRequest, session: URLSession = .shared) {
        task = session.webSocketTask(with: request)
        task.maximumMessageSize = CompanionNoiseConstants.maxMessageBytes + 1024
        task.resume()
    }

    public func ready() async throws {
        // A WebSocket control frame terminates at the relay. No Noise bytes reach the Mac.
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            task.sendPing { error in
                if let error { continuation.resume(throwing: self.mapped(error)) }
                else { continuation.resume() }
            }
        }
    }

    public func send(_ data: Data) async throws {
        do {
            try await task.send(.data(data))
        } catch {
            throw mapped(error)
        }
    }

    public func receive() async throws -> Data {
        let message: URLSessionWebSocketTask.Message
        do {
            message = try await task.receive()
        } catch {
            throw mapped(error)
        }
        switch message {
        case .data(let d): return d
        case .string: throw CompanionConnectionError.closed
        @unknown default: throw CompanionConnectionError.closed
        }
    }

    public func close() {
        task.cancel(with: .normalClosure, reason: nil)
    }

    private func mapped(_ error: Error) -> Error {
        if let http = task.response as? HTTPURLResponse, http.statusCode != 101 {
            var headers: [String: String] = [:]
            for (key, value) in http.allHeaderFields {
                if let key = key as? String, let value = value as? String { headers[key] = value }
            }
            return CompanionRelayRefusal(status: http.statusCode, headers: headers)
        }
        if let urlError = error as? URLError {
            switch urlError.code {
            case .cancelled: return CompanionConnectionError.closed
            default: return CompanionConnectionError.unreachable(.generic)
            }
        }
        return CompanionConnectionError.closed
    }
}

// MARK: - Results

/// A connection that passed `device.hello`.
public struct CompanionConnectResult: Equatable, Sendable {
    public let hello: DeviceHello
    /// The path this session runs over.
    public let path: CompanionPath
    /// The stored record, with `paths` replaced by the hello's when it sent a valid list. Persist it if it changed.
    public let record: PairedWorkspaceRecord
}

/// Everything a finished pairing gives the phone to store.
public struct CompanionPairingKeys: Sendable {
    public let record: PairedWorkspaceRecord
    public let devicePsk: Data
    public let phoneNoisePriv: Data
    public let deviceRelayPriv: Data
}

/// How a pairing ended once the keys were stored.
public enum CompanionPairingCompletion: Equatable, Sendable {
    /// The Mac answered `pair.done`: the phone is active.
    case activated
    /// The keys are stored but `pair.done` wasn't answered (a drop, a cancel): the first successful hello activates
    /// the phone. The app shows the final screen only after that hello.
    case pendingActivation
}

/// Non-blocking connection status reported by `CompanionRelayClient` during background reconnects.
public enum CompanionReconnectState: Equatable, Sendable {
    case idle
    case connecting
    case connected
    case offline(CompanionUnreachableHint)
    case terminal(CompanionConnectionError)
}

// MARK: - Client

/// The Noise IKpsk2 relay client.
///
/// One connection at a time. The single writer encrypts on this actor just before each send.
/// One reader task receives ciphertexts and hands
/// them back here to decrypt and dispatch by `streamId`. A generation number fences every task and timer of an older
/// connection, so nothing from it can publish after a reconnect.
public actor CompanionRelayClient {
    public struct SignedAct: Encodable, Sendable {
        let body: String, salt: String, challenge: String, assertion: WebAuthnAssertion
        public init(body: String, salt: String, challenge: String, assertion: WebAuthnAssertion) {
            self.body = body
            self.salt = salt
            self.challenge = challenge
            self.assertion = assertion
        }
    }
    public typealias Confirmation = @Sendable (String, String, Bool) async throws -> SignedAct?
    private var confirmation: Confirmation?
    public func setConfirmation(_ confirm: @escaping Confirmation) { confirmation = confirm }

    public struct Timing: Sendable {
        public var connect: Duration
        public var call: Duration
        public var ping: Duration
        /// A PING not answered within this ends the session (spec: 10 s).
        public var pongDeadline: Duration
        /// Each direct path's `/v1/health` probe.
        public var probe: Duration
        /// The whole direct attempt (handshake and `device.hello`; for pairing, msg1 → msg2), so a LAN device that
        /// answers the probe and then stalls can't hold up the hosted fallback. Hosted keeps `connect`.
        public var directHandshake: Duration
        /// `device.hello`'s own deadline (a direct hello also has to land inside `directHandshake`).
        public var hello: Duration
        /// How long the phone waits for the Mac's answer to `pair.done`.
        public var pairDone: Duration
        /// Bounds on the wait for the owner's confirmation (the QR's `expiresAtMs`, clamped into this range).
        public var pairingWaitMin: Duration
        public var pairingWaitMax: Duration

        public init(
            connect: Duration = .seconds(15), call: Duration = .seconds(30), ping: Duration = .seconds(25),
            pongDeadline: Duration = .seconds(10), probe: Duration = .milliseconds(1200),
            directHandshake: Duration = .seconds(4), hello: Duration = .seconds(10), pairDone: Duration = .seconds(10),
            pairingWaitMin: Duration = .seconds(60), pairingWaitMax: Duration = .seconds(600)
        ) {
            self.connect = connect
            self.call = call
            self.ping = ping
            self.pongDeadline = pongDeadline
            self.probe = probe
            self.directHandshake = directHandshake
            self.hello = hello
            self.pairDone = pairDone
            self.pairingWaitMin = pairingWaitMin
            self.pairingWaitMax = pairingWaitMax
        }
    }

    private struct PendingCall {
        let continuation: CheckedContinuation<Data, Error>
        var assembled = Data()
        var nextSeq: UInt32 = 0
        let deadline: Task<Void, Never>
    }

    private struct WatchState {
        let continuation: AsyncThrowingStream<Data, Error>.Continuation
        var nextSeq: UInt32 = 0
    }

    private struct RPCRequest<P: Encodable>: Encodable {
        let method: String
        let params: P
    }

    private struct EmptyParams: Encodable, Sendable {}

    private let socketFactory: CompanionSocketFactory
    /// The one Mac this client may ever connect to (nil: unpinned, used only for pairing). A pinned client refuses any
    /// other Mac's record before opening a socket, and never pairs.
    public nonisolated let pin: CompanionMacPin?
    private let healthProbe: CompanionHealthProbe
    private let discover: CompanionDirectDiscovery?
    private let sleep: CompanionSleep
    private let now: CompanionNow
    private let uptime: @Sendable () -> Double
    private let timing: Timing

    private var generation: UInt64 = 0
    /// The generation whose `device.hello` passed: only then is the session "connected" (A8).
    private var confirmedGeneration: UInt64?
    private var socket: (any CompanionSocket)?
    private var session: NoiseTransportSession?
    // The renderer may be suspended when a refusal overtakes buffered records.
    // Keep the reason local to that subscription, even after another one opens.
    private final class TerminalEnd { var error: Error? }
    private struct TerminalWatchState {
        let end: TerminalEnd
        var writer = TerminalPermit()
        let id: UInt32
        let token: UUID
        var wire: TerminalWire
        var credit = 16
        var group = Data()
        var permit: TerminalPermit?
        var flush: Task<Void, Never>?
    }
    private var terminalWatchState: TerminalWatchState?
    private let acceptTerminals: Bool
    private var hostedTerminal = false
    private var budget = TerminalBudget()
    private struct Outgoing: Sendable {
        let plaintext: Data
        let sid: UInt32
        let permit, writer: TerminalPermit?
    }
    private var outbox: AsyncStream<Outgoing>.Continuation?
    private var readerTask: Task<Void, Never>?
    private var writerTask: Task<Void, Never>?
    private var pingTask: Task<Void, Never>?
    private var pongDeadlineTask: Task<Void, Never>?
    /// The PING whose PONG is awaited, if any.
    private var awaitingPong: UInt32?
    private var pingSeq: UInt32 = 0
    private var nextStreamId: UInt32 = 1
    private var pending: [UInt32: PendingCall] = [:]
    private var watches: [UInt32: WatchState] = [:]
    /// Chunks taken but not yet credited back, per stream (B1).
    private var ungranted: [UInt32: UInt32] = [:]
    private var creditQueue: [UInt32] = []
    // At most eight open streams, each with at most five chunks and END.
    // New stream IDs must reach the Mac in the order they were allocated.
    private var requestQueue: [CompanionFrame] = []
    private var lastStartedStream: UInt32 = 0
    private var requestTurn = true
    private var transmitRetry: Task<Void, Never>?
    /// Calls waiting for one of the Mac's 8 stream slots (B2).
    private var slotWaiters: [(id: UInt64, continuation: CheckedContinuation<Void, Error>)] = []
    private var nextWaiterId: UInt64 = 0
    private var onSessionEnd: (@Sendable (CompanionSessionEnd) -> Void)?
    private var onReconnectReplay: (@Sendable (CompanionConnectResult) async -> Void)?
    private var onReconnectStateChange: (@Sendable (CompanionReconnectState) -> Void)?
    private var backgroundDialTask: Task<Void, Never>?
    private var backgroundDialId: UInt64 = 0
    private var backgroundWaiters: [@Sendable (Result<CompanionConnectResult, Error>) async -> Void] = []
    private var replayTask: Task<Void, Never>?
    public private(set) var reconnectState: CompanionReconnectState = .idle
    private var pairingSocket: (any CompanionSocket)?
    /// The socket of a session attempt still dialing, so `disconnect()` can close it (A9).
    private var dialSocket: (any CompanionSocket)?
    private var preparingRelay: (any CompanionSocket)?
    private var returnProbe: Task<Void, Never>?
    private var preferredDirect: (machine: String, path: CompanionPath)?
    /// Bumped by every `connect()` and `disconnect()`. A dial that sees it change (while probing, or before falling
    /// back to hosted) stops: a newer connect or a disconnect owns the client now.
    private var dialEpoch: UInt64 = 0
    /// Bumped by every pairing start and `cancelPairing()`: a cancelled pairing never falls back to hosted.
    private var pairingEpoch: UInt64 = 0
    /// The generation whose direct `device.hello` is still inside its deadline, if any.
    private var directHelloPending: UInt64?
    /// The last generation whose direct hello ran out of time (its failure counts as a network one).
    private var directHelloExpired: UInt64?
    /// The largest clock correction taken from a relay's `Date` header (one day).
    static let maxClockOffset: TimeInterval = 86_400
    /// Seconds to add to this iPhone's clock for relay tokens, learned once from a relay's `Date` header.
    public private(set) var clockOffset: TimeInterval = 0
    private var lastConnect: CompanionConnectResult?
    private var lastConnectGeneration: UInt64?

    /// Every async function is passed explicitly, never as a default argument: on Swift 6.3.3 a default-argument async
    /// function value here was miscompiled (AddressSanitizer: a WRITE into the binary's code from the task allocator,
    /// "freed pointer was not the last allocation" without it), while the same function passed explicitly is clean.
    /// The app uses `live(pinnedTo:discover:)`.
    public init(
        pinnedTo pin: CompanionMacPin? = nil,
        timing: Timing = Timing(),
        acceptTerminals: Bool = true,
        uptime: @escaping @Sendable () -> Double = { ProcessInfo.processInfo.systemUptime },
        healthProbe: @escaping CompanionHealthProbe,
        discover: CompanionDirectDiscovery? = nil,
        sleep: @escaping CompanionSleep,
        now: @escaping CompanionNow = { Date() },
        socketFactory: @escaping CompanionSocketFactory = { URLSessionCompanionSocket(request: $0) }
    ) {
        self.acceptTerminals = acceptTerminals
        self.uptime = uptime
        self.pin = pin
        self.timing = timing
        self.healthProbe = healthProbe
        self.discover = discover
        self.sleep = sleep
        self.now = now
        self.socketFactory = socketFactory
    }

    /// The app's client: the real health probe and timer, passed explicitly (see `init`).
    public static func live(pinnedTo pin: CompanionMacPin? = nil, discover: CompanionDirectDiscovery?) -> CompanionRelayClient {
        CompanionRelayClient(
            pinnedTo: pin, healthProbe: { url, timeout in await URLSessionHealthProbe.probe(url, timeout: timeout) }, discover: discover,
            sleep: { try await Task.sleep(for: $0) }
        )
    }

    /// The session's verified connect result (the hello that passed the identity checks, its path and refreshed record)
    /// while that session is live; nil otherwise. Lets a connection made for a background read be promoted to the
    /// Mac on screen without dialing again.
    public var liveSession: CompanionConnectResult? {
        guard isConnected, let lastConnect, lastConnectGeneration == generation else { return nil }
        return lastConnect
    }

    /// Called once per confirmed session when it ends on its own (not for `disconnect()`): lost, rekey or refused.
    public func setSessionEndHandler(_ handler: (@Sendable (CompanionSessionEnd) -> Void)?) {
        onSessionEnd = handler
    }

    /// Registers a background replay handler invoked off the critical path whenever a session connects or reconnects.
    /// Fenced to the confirmed generation so a superseded session never replays stale updates.
    public func setReconnectReplayHandler(_ handler: (@Sendable (CompanionConnectResult) async -> Void)?) {
        onReconnectReplay = handler
    }

    /// Observes non-blocking reconnect state changes (`connecting`, `connected`, `offline`, `terminal`, `idle`).
    public func setReconnectStateHandler(_ handler: (@Sendable (CompanionReconnectState) -> Void)?) {
        onReconnectStateChange = handler
    }

    /// A live session that passed `device.hello` and whose Noise keys are still usable.
    public var isConnected: Bool {
        guard let session, confirmedGeneration == generation else { return false }
        return !session.isExpired()
    }

    // MARK: Pairing (contract §1)

    /// Pairs with the Mac that showed `qr`.
    ///
    /// msg1 → msg2 (`awaiting_ready`) → `pair.ready {deviceName}` on stream 1; the code goes to `onCodeReady` (the Mac
    /// shows the same code once `pair.ready` lands). While the owner compares codes the phone pings every 20 s and waits
    /// at most until the QR's `expiresAtMs`. The Mac's RES to `pair.ready` is the outcome; an ERROR names why it ended.
    /// On success the keys go to `persist` (stored before anything else is sent), then `pair.done {deviceId}` on
    /// stream 3. A `persist` failure ends the pairing (the Mac's pending row expires on its own).
    public func pair(
        qr: PairingQRPayload,
        deviceName: String,
        macMove: Bool = false,
        onCodeReady: @Sendable (String) async -> Void,
        persist: @Sendable (CompanionPairingKeys) async throws -> Void
    ) async throws -> CompanionPairingCompletion {
        guard pin == nil else { throw CompanionMacRoutingError.pinned }
        try qr.validate(now: now())
        guard let macStaticPub = CompanionRelayAuth.base64UrlDecode(qr.macStaticPub),
              let pairPsk = CompanionRelayAuth.base64UrlDecode(qr.pairPsk)
        else {
            throw CompanionNoiseError.invalidInput("Malformed pairing QR payload")
        }
        let name = CompanionDeviceName.sanitized(deviceName) ?? "iPhone"

        let phoneNoise = X25519KeyPair.generate()
        let deviceRelay = Curve25519.Signing.PrivateKey()
        let prologue = try CompanionDerivations.pairingPrologue(workspaceId: qr.workspaceId, pairSessionId: qr.pairSessionId)
        let msg1Payload = try JSONSerialization.data(withJSONObject: [
            "protocolVersion": CompanionWire.protocolVersion,
            "mode": "pair",
            "deviceRelayPub": CompanionRelayAuth.base64UrlEncode(deviceRelay.publicKey.rawRepresentation),
        ], options: [.sortedKeys])
        let makeInitiator = {
            try NoiseIKpsk2Initiator(localStatic: phoneNoise, remoteStaticPublicKey: macStaticPub, psk: pairPsk, prologue: prologue)
        }

        pairingEpoch &+= 1
        let epoch = pairingEpoch
        var directReq: URLRequest?
        let probed = await firstHealthyDirect(qr.paths, machineId: qr.machineId)
        if let direct = probed.path,
           let url = CompanionPathRules.directSocketURL(direct.url, role: "pair", id: qr.pairSessionId) {
            directReq = URLRequest(url: url)
        }
        var hostedReq: URLRequest?
        if let hosted = qr.hostedPath, let token = qr.pairConnToken, let url = URL(string: hosted.url) {
            var req = URLRequest(url: url)
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
            hostedReq = req
        }
        try Task.checkCancellation()
        guard epoch == pairingEpoch else { throw CompanionConnectionError.closed }

        // A healthy direct address first, else the hosted relay. Hosted gets one try only if the direct socket failed
        // before message 1 was sent; after that the outcome is uncertain and the person starts again on the Mac.
        let ws: any CompanionSocket
        let pairSession: NoiseTransportSession
        if let directReq {
            do {
                (ws, pairSession) = try await openPairing(directReq, direct: true, msg1Payload: msg1Payload, initiator: makeInitiator())
            } catch CompanionConnectionError.unreachable(let hint) {
                guard let hostedReq else { throw CompanionConnectionError.unreachable(hint) }
                try Task.checkCancellation()
                guard epoch == pairingEpoch else { throw CompanionConnectionError.closed }
                (ws, pairSession) = try await openPairing(hostedReq, direct: false, msg1Payload: msg1Payload, initiator: makeInitiator())
            }
        } else if let hostedReq {
            (ws, pairSession) = try await openPairing(hostedReq, direct: false, msg1Payload: msg1Payload, initiator: makeInitiator())
        } else {
            throw CompanionConnectionError.unreachable(probed.sawOtherMachine ? .differentMachine : .noPath)
        }

        let link = PairingLink(socket: ws, session: pairSession)
        defer {
            link.stop()
            ws.close()
            if pairingSocket === ws { pairingSocket = nil }
        }

        let waitLimit = pairingWait(expiresAtMs: qr.expiresAtMs)
        let keys: CompanionPairingKeys
        do {
            try link.send(CompanionFrame(type: .req, streamId: CompanionWire.pairReadyStream, seq: 0, payload: try JSONEncoder().encode(
                RPCRequest(method: "pair.ready", params: macMove ? ["deviceName": name, "purpose": "mac-move-v1"] : ["deviceName": name])
            )))
            let code = try CompanionDerivations.confirmationCode(handshakeHash: pairSession.handshakeHash)
            await onCodeReady(code)
            link.startKeepalive(every: CompanionWire.pairingKeepalive, sleep: sleep)

            let timedOut = SentFlag()
            let sleeper = sleep
            let outcome: Data
            do {
                outcome = try await Self.withDeadline(waitLimit, sleep: sleeper, onTimeout: { timedOut.set(); ws.close() }) {
                    try await link.awaitAnswer(on: CompanionWire.pairReadyStream)
                }
            } catch {
                if timedOut.value { throw CompanionPairingError.expired }
                throw error
            }
            keys = try Self.pairingKeys(
                outcome: outcome, qr: qr, handshakeHash: pairSession.handshakeHash,
                phoneNoise: phoneNoise, deviceRelay: deviceRelay
            )
        } catch let error as CompanionPairingError {
            throw error
        } catch {
            // Cancelled by the person (or replaced by a newer scan): quiet.
            if error is CancellationError || epoch != pairingEpoch { throw CompanionConnectionError.closed }
            // Anything else after message 2: the pairing on the Mac is gone with this socket (A4).
            throw CompanionPairingError.interrupted
        }

        // The Mac keeps this device from here on (the RES was its linearization point): store the keys first.
        try await persist(keys)

        do {
            try link.send(CompanionFrame(type: .req, streamId: CompanionWire.pairDoneStream, seq: 0, payload: try JSONEncoder().encode(
                RPCRequest(method: "pair.done", params: ["deviceId": keys.record.deviceId])
            )))
            let done = try await Self.withDeadline(timing.pairDone, sleep: sleep, onTimeout: { ws.close() }) {
                try await link.awaitAnswer(on: CompanionWire.pairDoneStream)
            }
            let ok = (try? JSONSerialization.jsonObject(with: done) as? [String: Any]).flatMap { object in
                ((object["result"] as? [String: Any]) ?? object)["ok"] as? Bool
            } ?? false
            return ok ? .activated : .pendingActivation
        } catch {
            return .pendingActivation
        }
    }

    /// The wait for the owner's confirmation: until the QR's `expiresAtMs` by this iPhone's clock, clamped so a wrong
    /// clock can neither end it at once nor hold the socket for long.
    private func pairingWait(expiresAtMs: Double?) -> Duration {
        guard let expiresAtMs else { return timing.pairingWaitMax }
        // Clamp in floating point first: `expiresAtMs` comes from a scanned or pasted code, and Int64(_:) traps on a
        // value out of range.
        func milliseconds(_ d: Duration) -> Double { Double(d.components.seconds) * 1000 + Double(d.components.attoseconds) / 1e15 }
        let minMs = milliseconds(timing.pairingWaitMin), maxMs = milliseconds(timing.pairingWaitMax)
        let ms = expiresAtMs - now().timeIntervalSince1970 * 1000
        let clamped = ms.isFinite ? min(max(ms, minMs), maxMs) : maxMs
        return .milliseconds(Int64(clamped))
    }

    /// The RES to `pair.ready`: `{ ok, result: { deviceId, recoveryGeneration, pskEntropy } }`.
    private static func pairingKeys(
        outcome: Data, qr: PairingQRPayload, handshakeHash: Data, phoneNoise: X25519KeyPair,
        deviceRelay: Curve25519.Signing.PrivateKey
    ) throws -> CompanionPairingKeys {
        guard let object = try JSONSerialization.jsonObject(with: outcome) as? [String: Any] else {
            throw CompanionNoiseError.authenticationFailed
        }
        let result = (object["result"] as? [String: Any]) ?? object
        guard let deviceId = result["deviceId"] as? String, !deviceId.isEmpty, !deviceId.contains("\0"),
              let recoveryGeneration = result["recoveryGeneration"] as? String,
              let entropyB64 = result["pskEntropy"] as? String,
              let pskEntropy = CompanionRelayAuth.base64UrlDecode(entropyB64), pskEntropy.count == 32
        else {
            throw CompanionNoiseError.authenticationFailed
        }
        // The session prologue must be buildable from what the Mac sent, or every later connect would fail.
        _ = try CompanionDerivations.sessionPrologue(workspaceId: qr.workspaceId, deviceId: deviceId, recoveryGeneration: recoveryGeneration)
        let devicePsk = try CompanionDerivations.deriveDevicePsk(
            pskEntropy: pskEntropy, handshakeHash: handshakeHash, workspaceId: qr.workspaceId, deviceId: deviceId
        )
        let record = PairedWorkspaceRecord(
            workspaceId: qr.workspaceId,
            workspaceLabel: "Your Mac",
            machineId: qr.machineId,
            paths: qr.paths,
            macStaticPubBase64Url: qr.macStaticPub,
            deviceId: deviceId,
            recoveryGeneration: recoveryGeneration,
            pairedAt: Date()
        )
        return CompanionPairingKeys(
            record: record, devicePsk: devicePsk, phoneNoisePriv: phoneNoise.privateKey,
            deviceRelayPriv: deviceRelay.rawRepresentation
        )
    }

    /// Opens one pairing socket and runs msg1 → msg2 (which must say `awaiting_ready`).
    ///
    /// A failure before message 1 was sent (connect error, DNS, timeout before open) is `unreachable`: on a direct path
    /// hosted may be tried. A hosted upgrade refusal is the relay's verdict on the pairing token (401: the code expired or
    /// was used up; 503/404: the Mac isn't connected). Once message 1 may have reached the Mac, any failure is
    /// `CompanionPairingError.interrupted`: the person starts again on the Mac.
    private func openPairing(
        _ req: URLRequest,
        direct: Bool,
        msg1Payload: Data,
        initiator: NoiseIKpsk2Initiator
    ) async throws -> (any CompanionSocket, NoiseTransportSession) {
        let ws = socketFactory(req)
        pairingSocket?.close()
        pairingSocket = ws
        let msg1Sent = SentFlag()
        do {
            let msg1 = try initiator.writeMessage1(payload: msg1Payload)
            let limit = direct ? timing.directHandshake : timing.connect
            let msg2 = try await Self.withDeadline(limit, sleep: sleep, onTimeout: { ws.close() }) {
                try await ws.send(msg1)
                msg1Sent.set()
                return try await ws.receive()
            }
            let (payload, session) = try initiator.readMessage2(msg2)
            guard (try? CompanionHandshakeReply.parse(payload, mode: .pair)) == .awaitingReady else {
                throw CompanionPairingError.interrupted
            }
            return (ws, session)
        } catch {
            ws.close()
            if pairingSocket === ws { pairingSocket = nil }
            if !direct, let refusal = error as? CompanionRelayRefusal {
                if refusal.status == 401 { throw CompanionPairingError.expired }
                throw CompanionConnectionError.unreachable(refusal.hint)
            }
            if msg1Sent.value { throw CompanionPairingError.interrupted }
            throw CompanionConnectionError.unreachable(.generic)
        }
    }

    /// Closes an in-flight pairing socket (Cancel pairing, entering the demo).
    public func cancelPairing() {
        pairingEpoch &+= 1
        pairingSocket?.close()
        pairingSocket = nil
    }

    // MARK: Session

    /// Dials the Mac and runs the 1-RTT Noise IKpsk2 reconnect followed by the mandatory `device.hello` key
    /// confirmation. The hello must name the stored workspace and device.
    ///
    /// One handshake at a time, never two in parallel: probe every direct path's `/v1/health` at once (and, when none
    /// answers, browse Bonjour for this Mac); handshake on the first that answers with this Mac's `machineId`, else on
    /// the hosted relay. A direct attempt that fails for a network reason falls back to hosted exactly once. On a direct
    /// path everything before Noise succeeds counts as a network failure (it is unauthenticated). A refusal comes only
    /// from an authenticated source (msg2 `refused`, an encrypted `standing_revoked`) or the relay's 403
    /// `device_revoked`.
    @discardableResult
    public func connect(
        record: PairedWorkspaceRecord,
        devicePsk: Data,
        phoneNoisePriv: Data,
        deviceRelayPriv: Data
    ) async throws -> CompanionConnectResult {
        // Checked before anything else: another Mac's record never disturbs this client's session or opens a socket.
        if let pin, pin != CompanionMacPin(record: record) { throw CompanionMacRoutingError.otherMac }
        cancelBackgroundDial(with: CompanionConnectionError.closed)
        setReconnectState(.connecting)
        do {
            let result = try await dial(record: record, devicePsk: devicePsk, phoneNoisePriv: phoneNoisePriv, deviceRelayPriv: deviceRelayPriv)
            lastConnect = result
            lastConnectGeneration = generation
            setReconnectState(.connected)
            scheduleBackgroundReplay(result, generation: generation)
            return result
        } catch {
            applyConnectFailure(error)
            throw error
        }
    }

    /// Starts dialing in the background and returns immediately without blocking the caller or holding UI lists in a
    /// syncing state when the Mac host is asleep or offline. Concurrent calls coalesce onto the single in-flight
    /// handshake; once `device.hello` succeeds, updates replay in the background via `onReconnectReplay`.
    public func connectInBackground(
        record: PairedWorkspaceRecord,
        devicePsk: Data,
        phoneNoisePriv: Data,
        deviceRelayPriv: Data,
        onOutcome: (@Sendable (Result<CompanionConnectResult, Error>) async -> Void)? = nil
    ) {
        if let pin, pin != CompanionMacPin(record: record) {
            if let onOutcome { Task { await onOutcome(.failure(CompanionMacRoutingError.otherMac)) } }
            return
        }
        if let live = liveSession {
            let gen = generation
            setReconnectState(.connected)
            if let onOutcome {
                Task {
                    await onOutcome(.success(live))
                    self.scheduleBackgroundReplayIfCurrent(live, generation: gen)
                }
            } else {
                scheduleBackgroundReplay(live, generation: gen)
            }
            return
        }
        if let onOutcome { backgroundWaiters.append(onOutcome) }
        guard backgroundDialTask == nil else { return }

        setReconnectState(.connecting)
        backgroundDialId &+= 1
        let attemptId = backgroundDialId
        backgroundDialTask = Task { [weak self] in
            await self?.runBackgroundDial(
                attemptId: attemptId,
                record: record,
                devicePsk: devicePsk,
                phoneNoisePriv: phoneNoisePriv,
                deviceRelayPriv: deviceRelayPriv
            )
        }
    }

    private func runBackgroundDial(
        attemptId: UInt64,
        record: PairedWorkspaceRecord,
        devicePsk: Data,
        phoneNoisePriv: Data,
        deviceRelayPriv: Data
    ) async {
        do {
            let result = try await dial(record: record, devicePsk: devicePsk, phoneNoisePriv: phoneNoisePriv, deviceRelayPriv: deviceRelayPriv)
            guard attemptId == backgroundDialId else { return }
            let connectedGen = generation
            lastConnect = result
            lastConnectGeneration = connectedGen
            backgroundDialTask = nil
            let waiters = backgroundWaiters
            backgroundWaiters = []
            setReconnectState(.connected)
            for waiter in waiters {
                await waiter(.success(result))
            }
            scheduleBackgroundReplayIfCurrent(result, generation: connectedGen)
        } catch {
            guard attemptId == backgroundDialId else { return }
            backgroundDialTask = nil
            let waiters = backgroundWaiters
            backgroundWaiters = []
            applyConnectFailure(error)
            for waiter in waiters {
                await waiter(.failure(error))
            }
        }
    }

    private func cancelBackgroundDial(with error: Error) {
        backgroundDialId &+= 1
        backgroundDialTask?.cancel()
        backgroundDialTask = nil
        let waiters = backgroundWaiters
        backgroundWaiters = []
        guard !waiters.isEmpty else { return }
        Task {
            for waiter in waiters { await waiter(.failure(error)) }
        }
    }

    private func setReconnectState(_ next: CompanionReconnectState) {
        guard next != reconnectState else { return }
        reconnectState = next
        onReconnectStateChange?(next)
    }

    private func applyConnectFailure(_ error: Error) {
        switch CompanionConnectionPolicy.verdict(for: error) {
        case .unreachable(let hint):
            setReconnectState(.offline(hint))
        case .refused(let reason):
            setReconnectState(.terminal(.refused(reason)))
        case .damaged:
            let detail = (error as? CompanionConnectionError).flatMap {
                if case .damaged(let msg) = $0 { return msg }
                return nil
            } ?? "invalid stored data"
            setReconnectState(.terminal(.damaged(detail)))
        case .superseded:
            if backgroundDialTask == nil && !isConnected {
                setReconnectState(.idle)
            }
        }
    }

    private func scheduleBackgroundReplayIfCurrent(_ result: CompanionConnectResult, generation gen: UInt64) {
        guard gen == generation, isConnected else { return }
        scheduleBackgroundReplay(result, generation: gen)
    }

    private func scheduleBackgroundReplay(_ result: CompanionConnectResult, generation gen: UInt64) {
        replayTask?.cancel()
        replayTask = nil
        guard let handler = onReconnectReplay else { return }
        replayTask = Task { [weak self] in
            guard !Task.isCancelled, await self?.isGenerationConfirmed(gen) == true else { return }
            await handler(result)
        }
    }

    private func isGenerationConfirmed(_ gen: UInt64) -> Bool {
        gen == generation && isConnected
    }

    private func dial(
        record: PairedWorkspaceRecord,
        devicePsk: Data,
        phoneNoisePriv: Data,
        deviceRelayPriv: Data
    ) async throws -> CompanionConnectResult {
        preparingRelay?.close()
        preparingRelay = nil
        dialSocket?.close()
        teardown(CompanionConnectionError.closed)
        dialEpoch &+= 1
        let epoch = dialEpoch

        guard let macStaticPub = CompanionRelayAuth.base64UrlDecode(record.macStaticPubBase64Url), macStaticPub.count == 32 else {
            throw CompanionConnectionError.damaged("invalid stored record")
        }
        // A stored list that no longer validates as a whole (rules tightened by an update) keeps whatever paths still
        // pass on their own, so a hosted path stays usable (A3).
        let paths: [CompanionPath]
        if (try? CompanionPathRules.validate(record.paths)) != nil {
            paths = record.paths
        } else {
            paths = record.paths.filter { (try? CompanionPathRules.validate($0)) != nil }
            guard !paths.isEmpty else { throw CompanionConnectionError.damaged("invalid stored paths") }
        }
        let keys: SessionKeys
        do {
            keys = SessionKeys(
                phoneNoise: try X25519KeyPair(privateKey: phoneNoisePriv),
                relayKey: try Curve25519.Signing.PrivateKey(rawRepresentation: deviceRelayPriv),
                macStaticPub: macStaticPub,
                devicePsk: devicePsk,
                prologue: try CompanionDerivations.sessionPrologue(
                    workspaceId: record.workspaceId,
                    deviceId: record.deviceId,
                    recoveryGeneration: record.recoveryGeneration
                )
            )
            _ = try keys.initiator()
        } catch {
            throw CompanionConnectionError.damaged("invalid stored keys")
        }

        let hosted = paths.last { $0.kind == .hosted }
        let direct = paths.filter { $0.kind == .direct }
        let hint = preferredDirect
        preferredDirect = nil
        let preferred = hint?.machine == record.machineId && direct.contains(where: { $0 == hint?.path }) ? hint?.path : nil
        if let hosted, !direct.isEmpty {
            let winner = await race(direct, preferred: preferred, hosted: hosted, record: record, keys: keys, epoch: epoch)
            guard epoch == dialEpoch, !Task.isCancelled else {
                winner.socket?.close()
                throw CompanionConnectionError.closed
            }
            switch winner.direct {
            case .success(let connected):
                winner.socket?.close()
                return connected
            case .failure(CompanionConnectionError.unreachable(let hint)):
                return try await attemptHosted(hosted, record: record, keys: keys, epoch: epoch,
                                               fallbackHint: hint == .differentMachine ? hint : .generic, prepared: winner.socket)
            case .failure(let error):
                winner.socket?.close()
                throw error
            }
        }
        if let hosted {
            return try await attemptHosted(hosted, record: record, keys: keys, epoch: epoch, fallbackHint: .generic)
        }
        return try await dialDirect(direct, preferred: preferred, record: record, keys: keys, epoch: epoch)
    }

    private enum Candidate: Sendable {
        case direct(Result<CompanionConnectResult, Error>)
        case relay((any CompanionSocket)?)
    }

    // Race direct against the authenticated relay *upgrade*. Sending two Noise handshakes
    // would let a late loser evict the live device session. Drain direct before using the relay.
    private func race(_ paths: [CompanionPath], preferred: CompanionPath?, hosted: CompanionPath,
                      record: PairedWorkspaceRecord, keys: SessionKeys, epoch: UInt64) async
        -> (direct: Result<CompanionConnectResult, Error>, socket: (any CompanionSocket)?) {
        await withTaskGroup(of: Candidate.self) { group in
            group.addTask {
                do { return .direct(.success(try await self.dialDirect(paths, preferred: preferred, record: record, keys: keys, epoch: epoch))) }
                catch { return .direct(.failure(error)) }
            }
            group.addTask { [sleep] in
                do { try await sleep(.milliseconds(200)) } catch { return .relay(nil) }
                return .relay(await self.prepare(hosted, record: record, keys: keys, epoch: epoch))
            }
            var direct: Result<CompanionConnectResult, Error>?
            var prepared: (any CompanionSocket)?
            for await candidate in group {
                switch candidate {
                case .direct(let result):
                    direct = result
                    // Let an upgrade already in flight finish if it is needed for fallback.
                    if case .failure(CompanionConnectionError.unreachable) = result, preparingRelay != nil { continue }
                    group.cancelAll()
                case .relay(let ready):
                    prepared = ready
                    guard ready != nil, direct == nil, epoch == dialEpoch, !isConnected else { continue }
                    group.cancelAll()
                    dialSocket?.close()
                }
            }
            return (direct ?? .failure(CompanionConnectionError.closed), prepared)
        }
    }

    private func hostedRequest(_ path: CompanionPath, record: PairedWorkspaceRecord, keys: SessionKeys) throws -> URLRequest {
        guard let url = URL(string: path.url), let audience = CompanionRelayAuth.audience(forHostedURL: path.url) else {
            throw CompanionConnectionError.damaged("invalid stored record")
        }
        let token = try CompanionRelayAuth.signDeviceToken(privateKey: keys.relayKey, machineId: record.machineId,
            deviceId: record.deviceId, audience: audience, now: now().addingTimeInterval(clockOffset))
        var req = URLRequest(url: url)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return req
    }

    private func prepare(_ path: CompanionPath, record: PairedWorkspaceRecord, keys: SessionKeys, epoch: UInt64) async -> (any CompanionSocket)? {
        guard !Task.isCancelled, epoch == dialEpoch, !isConnected, let request = try? hostedRequest(path, record: record, keys: keys) else { return nil }
        let ws = socketFactory(request)
        preparingRelay = ws
        defer { if preparingRelay === ws { preparingRelay = nil } }
        do {
            try await withTaskCancellationHandler {
                try await Self.withDeadline(timing.connect, sleep: sleep, onTimeout: { ws.close() }) { try await ws.ready() }
            } onCancel: { ws.close() }
            try Task.checkCancellation()
            return ws
        } catch {
            ws.close()
            return nil
        }
    }

    private func dialDirect(_ paths: [CompanionPath], preferred: CompanionPath?, record: PairedWorkspaceRecord,
                            keys: SessionKeys, epoch: UInt64) async throws -> CompanionConnectResult {
        var remaining = paths
        var browse = !remaining.isEmpty
        var other = false
        var attempted = false
        var first = preferred
        while !Task.isCancelled {
            let probed = await firstHealthyDirect(first.map { [$0] } ?? remaining, machineId: record.machineId)
            guard epoch == dialEpoch else { throw CompanionConnectionError.closed }
            if Task.isCancelled { break }
            other = other || probed.sawOtherMachine
            if let preferred = first {
                first = nil
                remaining.removeAll { $0 == preferred }
                if probed.path == nil { continue }
            }
            if let direct = probed.path {
                attempted = true
                remaining.removeAll { $0 == direct }
                do {
                    return try await attempt(direct, record: record, keys: keys, epoch: epoch)
                } catch CompanionConnectionError.unreachable {
                    guard epoch == dialEpoch else { throw CompanionConnectionError.closed }
                    continue
                }
            }
            guard browse, let discover else { break }
            browse = false
            remaining = await discover(record.machineId).filter {
                $0.kind == .direct && !paths.contains($0) && (try? CompanionPathRules.validate($0)) != nil
            }
            guard epoch == dialEpoch else { throw CompanionConnectionError.closed }
        }
        throw CompanionConnectionError.unreachable(other ? .differentMachine : attempted ? .generic : .noPath)
    }

    /// The hosted attempt, with one retry after learning the relay's clock (contract §2.7 `clockSkew`).
    private func attemptHosted(
        _ hosted: CompanionPath, record: PairedWorkspaceRecord, keys: SessionKeys, epoch: UInt64,
        fallbackHint: CompanionUnreachableHint, prepared: (any CompanionSocket)? = nil
    ) async throws -> CompanionConnectResult {
        var corrected = false
        while true {
            do {
                return try await attempt(hosted, record: record, keys: keys, epoch: epoch, prepared: corrected ? nil : prepared)
            } catch let refusal as CompanionRelayRefusal {
                if refusal.isTerminal { throw CompanionConnectionError.refused(CompanionStreamZeroCode.deviceRevoked) }
                if refusal.isClockSkew {
                    guard !corrected, let serverDate = refusal.serverDate else {
                        throw CompanionConnectionError.unreachable(.clockSkew)
                    }
                    // The relay's Date header is unauthenticated: an offset past a day is not a clock to adopt.
                    let offset = serverDate.timeIntervalSince(now())
                    guard offset.isFinite, abs(offset) <= Self.maxClockOffset else {
                        throw CompanionConnectionError.unreachable(.clockSkew)
                    }
                    corrected = true
                    clockOffset = offset
                    guard epoch == dialEpoch else { throw CompanionConnectionError.closed }
                    continue
                }
                throw CompanionConnectionError.unreachable(refusal.hint)
            } catch CompanionConnectionError.unreachable(.generic) where fallbackHint != .generic {
                throw CompanionConnectionError.unreachable(fallbackHint)
            }
        }
    }

    /// Everything one session handshake needs, checked once before dialing. A fresh initiator per attempt.
    private struct SessionKeys: Sendable {
        let phoneNoise: X25519KeyPair
        let relayKey: Curve25519.Signing.PrivateKey
        let macStaticPub: Data
        let devicePsk: Data
        let prologue: Data

        func initiator() throws -> NoiseIKpsk2Initiator {
            try NoiseIKpsk2Initiator(localStatic: phoneNoise, remoteStaticPublicKey: macStaticPub, psk: devicePsk, prologue: prologue)
        }
    }

    /// One socket, one handshake, one hello, on one path. A hosted upgrade refusal is thrown as `CompanionRelayRefusal`
    /// (the caller decides); everything else as `CompanionConnectionError`.
    private func attempt(
        _ path: CompanionPath,
        record: PairedWorkspaceRecord,
        keys: SessionKeys,
        epoch: UInt64, prepared: (any CompanionSocket)? = nil
    ) async throws -> CompanionConnectResult {
        let gen = generation
        let started = ContinuousClock.now
        let budget = path.kind == .direct ? timing.directHandshake : timing.connect
        let initiator: NoiseIKpsk2Initiator
        let ws: any CompanionSocket
        do {
            initiator = try keys.initiator()
            if let prepared {
                ws = prepared
            } else if path.kind == .direct {
                guard let url = CompanionPathRules.directSocketURL(path.url, role: "device", id: record.deviceId) else {
                    throw CompanionConnectionError.damaged("invalid stored record")
                }
                ws = socketFactory(URLRequest(url: url))
            } else {
                ws = socketFactory(try hostedRequest(path, record: record, keys: keys))
            }
        } catch let error as CompanionConnectionError {
            throw error
        } catch {
            throw CompanionConnectionError.damaged("invalid stored keys")
        }
        dialSocket?.close()
        dialSocket = ws
        defer { if dialSocket === ws { dialSocket = nil } }

        let msg1Payload = try JSONSerialization.data(withJSONObject: [
            "protocolVersion": CompanionWire.protocolVersion,
            "mode": "session",
            "deviceId": record.deviceId,
        ], options: [.sortedKeys])
        let msg1 = try initiator.writeMessage1(payload: msg1Payload)

        let msg2: Data
        do {
            msg2 = try await Self.withDeadline(budget, sleep: sleep, onTimeout: { ws.close() }) {
                try await ws.send(msg1)
                return try await ws.receive()
            }
        } catch let refusal as CompanionRelayRefusal {
            ws.close()
            // Unauthenticated on a direct path (any LAN device can refuse an upgrade): a network failure.
            if path.kind == .direct { throw CompanionConnectionError.unreachable(.generic) }
            throw refusal
        } catch {
            ws.close()
            throw CompanionConnectionError.unreachable(.generic)
        }

        guard gen == generation, epoch == dialEpoch else {
            ws.close()
            throw CompanionConnectionError.closed
        }

        let transport: NoiseTransportSession
        let status: CompanionHandshakeStatus
        do {
            let (payload, session) = try initiator.readMessage2(msg2)
            transport = session
            do {
                status = try CompanionHandshakeReply.parse(payload, mode: .session)
            } catch {
                ws.close()
                throw CompanionConnectionError.unreachable(.protocolMismatch)
            }
        } catch let error as CompanionConnectionError {
            throw error
        } catch {
            ws.close()
            // A msg2 that doesn't decrypt proves nothing about the Mac (whoever holds that address, or the relay, can
            // send garbage): a network failure, so hosted still gets its try.
            throw CompanionConnectionError.unreachable(.generic)
        }
        if case .refused(let reason) = status {
            // Authenticated: the Mac completed the handshake only to say this iPhone no longer belongs. Terminal.
            ws.close()
            throw CompanionConnectionError.refused(reason)
        }

        hostedTerminal = acceptTerminals && path.kind == .hosted
        install(socket: ws, session: transport, generation: gen)

        // Everything from here tears down only this attempt's own session: a newer connect that started while hello
        // was in flight (actor reentrancy) keeps its socket.
        // A direct hello must also land inside the attempt's budget; past it, this session is torn down and the
        // failure counts as a network one (hosted gets its try).
        var helloDeadline: Task<Void, Never>?
        if path.kind == .direct {
            let remaining = budget - (ContinuousClock.now - started)
            directHelloPending = gen
            let sleeper = sleep
            helloDeadline = Task { [weak self] in
                try? await sleeper(max(remaining, .zero))
                guard !Task.isCancelled else { return }
                await self?.expireDirectHello(generation: gen)
            }
        }
        defer {
            helloDeadline?.cancel()
            if directHelloPending == gen { directHelloPending = nil }
        }
        let hello: DeviceHello
        do {
            let features = (acceptTerminals ? ["terminals.v1"] : []) + [DirectChat.secretFeature, "task.queued.v1"] + (confirmation == nil ? [] : ["passkey.act.v1", "task.recovery.v1", "chat.direct.move.v1"])
            hello = try await call("device.hello", params: ["features": features], as: DeviceHello.self, timeout: timing.hello, requireConfirmed: false)
            if directHelloPending == gen { directHelloPending = nil }
        } catch {
            teardown(CompanionConnectionError.closed, ifGeneration: gen)
            // A newer connect (or a disconnect) took over while the hello was in flight: it owns the client now.
            guard epoch == dialEpoch else { throw CompanionConnectionError.closed }
            if case CompanionConnectionError.refused = error { throw error }
            // Only an encrypted refusal of this device's standing is terminal. A timeout, the Mac's own failure or an
            // unreadable answer means the Mac couldn't answer: a network-class failure.
            if let rpc = error as? CompanionRPCError {
                switch rpc.code {
                case CompanionRPCError.standingRevoked, CompanionStreamZeroCode.accountRevoked:
                    throw CompanionConnectionError.refused(CompanionStreamZeroCode.accountRevoked)
                case CompanionStreamZeroCode.deviceRevoked:
                    throw CompanionConnectionError.refused(CompanionStreamZeroCode.deviceRevoked)
                default:
                    throw CompanionConnectionError.unreachable(.generic)
                }
            }
            throw CompanionConnectionError.unreachable(.generic)
        }
        guard gen == generation, epoch == dialEpoch else { throw CompanionConnectionError.closed }
        guard hello.workspaceId == record.workspaceId, hello.deviceId == record.deviceId else {
            teardown(CompanionConnectionError.closed, ifGeneration: gen)
            throw CompanionConnectionError.damaged("identity mismatch")
        }
        confirmedGeneration = gen
        // Only a hello that passed the identity checks may change where we dial next time.
        let refreshed = hello.validPaths.map { record.with(paths: $0) } ?? record
        return CompanionConnectResult(hello: hello, path: path, record: refreshed)
    }

    /// A direct hello still unanswered at the deadline: end that session (its pending hello fails with `.closed`).
    private func expireDirectHello(generation gen: UInt64) {
        guard directHelloPending == gen, gen == generation else { return }
        directHelloPending = nil
        directHelloExpired = gen
        teardown(CompanionConnectionError.closed, ifGeneration: gen)
    }

    /// Probes every direct path's `/v1/health` in parallel (each bounded by `timing.probe`) and returns the first to
    /// answer with `machineId`, and whether any answered for a different machine (stale DHCP, or a reset Mac).
    private func firstHealthyDirect(_ paths: [CompanionPath], machineId: String) async -> (path: CompanionPath?, sawOtherMachine: Bool) {
        let directs = paths.filter { $0.kind == .direct }
        guard !directs.isEmpty else { return (nil, false) }
        let probe = healthProbe
        let timeout = timing.probe
        let sleeper = sleep
        return await withTaskGroup(of: (CompanionPath, String?).self) { group in
            for path in directs {
                guard let health = CompanionPathRules.healthURL(forDirect: path.url) else { continue }
                group.addTask {
                    let answered = await withTaskGroup(of: String?.self) { race in
                        race.addTask { await probe(health, timeout) }
                        race.addTask {
                            try? await sleeper(timeout)
                            return nil
                        }
                        let first = await race.next() ?? nil
                        race.cancelAll()
                        return first
                    }
                    return (path, answered)
                }
            }
            var sawOther = false
            for await (path, answered) in group {
                if answered == machineId {
                    group.cancelAll()
                    return (path, sawOther)
                }
                if let answered, !answered.isEmpty { sawOther = true }
            }
            return (nil, sawOther)
        }
    }

    /// Ends the session, closes any dial in flight, and fails every pending call with `.closed`.
    public func disconnect() {
        cancelBackgroundDial(with: CompanionConnectionError.closed)
        dialEpoch &+= 1
        preparingRelay?.close()
        preparingRelay = nil
        preferredDirect = nil
        dialSocket?.close()
        dialSocket = nil
        teardown(CompanionConnectionError.closed)
        setReconnectState(.idle)
    }

    /// Sends a PING now (the app came to the foreground, the network changed): a dead socket is found within the PONG
    /// deadline instead of on the next read.
    public func checkAlive() {
        guard confirmedGeneration == generation, session != nil else { return }
        sendPing(generation: generation)
        // AppState calls this on a path change or return to foreground. A health
        // response is only a hint. Do not evict a working relay or replay writes.
        guard let live = liveSession, live.path.kind == .hosted else { return }
        let record = live.record
        let approved = record.paths.filter { $0.kind == .direct && (try? CompanionPathRules.validate($0)) != nil }
        returnProbe?.cancel()
        preferredDirect = nil
        returnProbe = Task { [weak self, generation] in
            guard let self else { return }
            let result = await self.firstHealthyDirect(approved, machineId: record.machineId)
            guard !Task.isCancelled, let path = result.path else { return }
            await self.rememberDirect(path, machine: record.machineId, generation: generation)
        }
    }

    private func rememberDirect(_ path: CompanionPath, machine: String, generation gen: UInt64) {
        guard gen == generation, isConnected, !Task.isCancelled else { return }
        preferredDirect = (machine, path)
    }

    // MARK: Calls

    /// One unary RPC, decoded from its `{ ok, result }` envelope.
    public func call<R: Decodable & Sendable>(
        _ method: String,
        params: some Encodable & Sendable,
        as type: R.Type = R.self,
        timeout: Duration? = nil
    ) async throws -> R {
        try await call(method, params: params, as: type, timeout: timeout, requireConfirmed: true)
    }

    private func call<R: Decodable & Sendable>(
        _ method: String,
        params: some Encodable & Sendable,
        as type: R.Type,
        timeout: Duration?,
        requireConfirmed: Bool
    ) async throws -> R {
        let raw = try await callRaw(method, params: params, timeout: timeout, requireConfirmed: requireConfirmed)
        do {
            let envelope = try JSONDecoder().decode(CompanionRPCEnvelope<R>.self, from: raw)
            guard envelope.ok else {
                throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Response was not ok")
            }
            return envelope.result
        } catch let error as CompanionRPCError {
            throw error
        } catch {
            throw CompanionRPCError(code: CompanionRPCError.invalidResponse, message: String(describing: error))
        }
    }

    /// One unary RPC; returns the reassembled response payload (the raw `{ ok, result }` JSON). `timeout` defaults to
    /// `timing.call`. Waits for a free stream slot when 8 are open (B2).
    public func callRaw(_ method: String, params: some Encodable & Sendable, timeout: Duration? = nil) async throws -> Data {
        try await callRaw(method, params: params, timeout: timeout, requireConfirmed: true)
    }

    private func callRaw(
        _ method: String, params: some Encodable & Sendable, timeout: Duration?, requireConfirmed: Bool
    ) async throws -> Data {
        let gen = generation
        do { return try await sendRaw(method, params: params, timeout: timeout, requireConfirmed: requireConfirmed) }
        catch let error as CompanionRPCError where requireConfirmed &&
            (error.code == "phone_live_required" || error.code == "phone_session_required") {
            guard generation == gen, let confirmation, liveSession?.hello.features?.contains("passkey.act.v1") == true else { throw error }
            let body = String(decoding: try JSONEncoder().encode(params), as: UTF8.self)
            let signed = try await confirmation(method, body, error.code == "phone_live_required")
            guard gen == generation else { throw CompanionConnectionError.closed }
            try Task.checkCancellation()
            if let signed {
                return try await sendRaw(method, params: ["phoneAct": signed], timeout: timeout, requireConfirmed: true)
            }
            return try await sendRaw(method, params: params, timeout: timeout, requireConfirmed: true)
        }
    }

    private func sendRaw(
        _ method: String, params: some Encodable & Sendable, timeout: Duration?, requireConfirmed: Bool
    ) async throws -> Data {
        let gen = generation
        guard session != nil, !requireConfirmed || confirmedGeneration == gen else { throw CompanionConnectionError.closed }
        if method == "chat.direct.secret" {
            guard liveSession?.hello.features?.contains(DirectChat.secretFeature) == true,
                  openStreams < CompanionWire.maxStreams else { throw CompanionConnectionError.closed }
            try Task.checkCancellation()
        }
        let payload = try JSONEncoder().encode(RPCRequest(method: method, params: params))
        try await acquireSlot(generation: gen)
        if method == "chat.direct.secret" {
            guard generation == gen, isConnected else { throw CompanionConnectionError.closed }
            try Task.checkCancellation()
        }
        let streamId = allocateStreamId()
        let frames = try CompanionFrame.splitRequest(streamId: streamId, payload: payload)
        let callTimeout = timeout ?? timing.call
        let sleeper = sleep

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Data, Error>) in
                let deadline = Task { [weak self] in
                    try? await sleeper(callTimeout)
                    guard !Task.isCancelled else { return }
                    await self?.expireCall(streamId, generation: gen, after: callTimeout)
                }
                pending[streamId] = PendingCall(continuation: continuation, deadline: deadline)
                queueRequest(frames)
            }
        } onCancel: {
            Task { await self.cancelCall(streamId, generation: gen) }
        }
    }

    /// A streaming RPC. Each CHUNK payload is yielded as one element; END finishes the stream; ERROR throws.
    /// Terminating the stream early (the consumer stops iterating) sends CANCEL, which stops watching only.
    ///
    /// The returned stream is pulled, not pushed: credit goes back to the Mac as the consumer takes chunks (in batches
    /// of 8), so the Mac's pacing holds and what waits here is bounded by the credit the Mac was given. At most four
    /// watches at once (the Mac's cap); a fifth is refused here with `too_many_streams`.
    public func watch(method: String, params: some Encodable & Sendable) throws -> AsyncThrowingStream<Data, Error> {
        let gen = generation
        guard session != nil, confirmedGeneration == gen else { throw CompanionConnectionError.closed }
        guard watches.count < CompanionWire.maxWatches, openStreams < CompanionWire.maxStreams else {
            throw CompanionRPCError(code: CompanionRPCError.tooManyStreams, message: "Too many live views are already open")
        }
        let streamId = allocateStreamId()
        let payload = try JSONEncoder().encode(RPCRequest(method: method, params: params))
        let frames = try CompanionFrame.splitRequest(streamId: streamId, payload: payload)

        let (arrived, continuation) = AsyncThrowingStream<Data, Error>.makeStream(bufferingPolicy: .unbounded)
        watches[streamId] = WatchState(continuation: continuation)
        continuation.onTermination = { [weak self] _ in
            Task { await self?.endWatch(streamId, generation: gen) }
        }
        queueRequest(frames)
        let pull = WatchPull(arrived) { [weak self] in
            await self?.watchChunkTaken(streamId, generation: gen)
        }
        return AsyncThrowingStream { try await pull.next() }
    }

    /// The consumer took one chunk: credit it back once a batch has been taken.
    private func watchChunkTaken(_ sid: UInt32, generation gen: UInt64) {
        guard gen == generation, watches[sid] != nil else { return }
        chunkTaken(sid)
    }

    // MARK: Internals

    private var openStreams: Int { pending.count + watches.count }

    /// Calls queued behind the 8-stream cap (for tests).
    var callsWaitingForSlot: Int { slotWaiters.count }

    private func allocateStreamId() -> UInt32 {
        let id = nextStreamId
        nextStreamId &+= 2
        return id
    }

    /// Returns once fewer than 8 streams are open on this generation's session; throws `.closed` if it ends first.
    private func acquireSlot(generation gen: UInt64) async throws {
        while openStreams >= CompanionWire.maxStreams {
            nextWaiterId &+= 1
            let id = nextWaiterId
            try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                    slotWaiters.append((id, continuation))
                }
            } onCancel: {
                Task { await self.cancelWaiter(id) }
            }
            guard gen == generation, session != nil else { throw CompanionConnectionError.closed }
        }
    }

    private func cancelWaiter(_ id: UInt64) {
        guard let index = slotWaiters.firstIndex(where: { $0.id == id }) else { return }
        slotWaiters.remove(at: index).continuation.resume(throwing: CancellationError())
    }

    /// A stream closed: let the oldest waiting call try for its slot.
    private func slotFreed() {
        guard !slotWaiters.isEmpty, openStreams < CompanionWire.maxStreams else { return }
        slotWaiters.removeFirst().continuation.resume()
    }

    private func removeWatch(_ sid: UInt32) -> WatchState? {
        guard let watch = watches.removeValue(forKey: sid) else { return nil }
        discardQueuedFrames(sid)
        slotFreed()
        return watch
    }

    private func install(socket ws: any CompanionSocket, session transport: NoiseTransportSession, generation gen: UInt64) {
        socket = ws
        session = transport
        nextStreamId = 1
        awaitingPong = nil

        let (stream, continuation) = AsyncStream<Outgoing>.makeStream(bufferingPolicy: .unbounded)
        outbox = continuation
        writerTask = Task { [weak self] in
            for await item in stream {
                guard !Task.isCancelled, let self else { return }
                do { try await self.write(item, to: ws, generation: gen) }
                catch {
                    await self.connectionLost(generation: gen, end: .lost)
                    return
                }
            }
        }
        readerTask = Task { [weak self] in
            while !Task.isCancelled {
                let ciphertext: Data
                do {
                    ciphertext = try await ws.receive()
                } catch {
                    await self?.connectionLost(generation: gen, end: .lost)
                    return
                }
                guard let self else { return }
                await self.ingest(ciphertext, generation: gen)
            }
        }
        let interval = timing.ping
        let sleeper = sleep
        pingTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await sleeper(interval) } catch { return }
                guard !Task.isCancelled, let self else { return }
                await self.sendPing(generation: gen)
            }
        }
    }

    /// Only this session's single socket writer consumes send nonces. Discard
    /// cancelled input before encryption so the next watch keeps nonce order.
    private func write(_ item: Outgoing, to ws: any CompanionSocket, generation gen: UInt64) async throws {
        guard gen == generation, let session else { throw CompanionConnectionError.closed }
        guard item.permit?.valid != false, item.writer?.valid != false else {
            if terminalWatchState?.id == item.sid { abortTerminal(item.sid, TerminalFailure.stopped) }
            return
        }
        try await ws.send(session.encrypt(item.plaintext))
    }

    private func enqueue(_ frame: CompanionFrame, permit: TerminalPermit? = nil) throws {
        guard session != nil, let outbox else { throw CompanionConnectionError.closed }
        let plaintext = try frame.encode()
        if hostedTerminal {
            try budget.charge(frame, terminalCredit: frame.type == .credit && terminalWatchState?.id == frame.streamId, at: uptime())
        }
        outbox.yield(Outgoing(plaintext: plaintext, sid: frame.streamId, permit: permit,
                             writer: permit == nil ? nil : terminalWatchState?.writer))
    }

    /// One PING with a PONG deadline (A6). A ping already awaiting its PONG isn't doubled.
    private func sendPing(generation gen: UInt64) {
        guard gen == generation, session != nil, awaitingPong == nil else { return }
        var bytes = [UInt8](repeating: 0, count: 8)
        for i in bytes.indices { bytes[i] = UInt8.random(in: 0...255) }
        pingSeq &+= 1
        let seq = pingSeq
        do {
            try enqueue(CompanionFrame(type: .ping, streamId: 0, seq: seq, payload: Data(bytes)))
        } catch {
            return
        }
        awaitingPong = seq
        let limit = timing.pongDeadline
        let sleeper = sleep
        pongDeadlineTask?.cancel()
        pongDeadlineTask = Task { [weak self] in
            do { try await sleeper(limit) } catch { return }
            guard !Task.isCancelled else { return }
            await self?.pongDeadlinePassed(seq: seq, generation: gen)
        }
    }

    private func pongDeadlinePassed(seq: UInt32, generation gen: UInt64) {
        guard gen == generation, awaitingPong == seq else { return }
        connectionLost(generation: gen, end: .lost)
    }

    private func ingest(_ ciphertext: Data, generation gen: UInt64) {
        guard gen == generation, let session else { return }
        let plaintext: Data
        do {
            plaintext = try session.decrypt(ciphertext)
        } catch {
            connectionLost(generation: gen, end: .lost)
            return
        }
        let frame: CompanionFrame
        do {
            frame = try CompanionFrame.decode(plaintext)
        } catch CompanionFramingError.unknownFrameType {
            // Authenticated, just from a newer Mac: skip the frame, keep the session.
            return
        } catch {
            connectionLost(generation: gen, end: .lost)
            return
        }
        dispatch(frame, generation: gen)
    }

    private func dispatch(_ frame: CompanionFrame, generation gen: UInt64) {
        let sid = frame.streamId
        if let t = terminalWatchState, t.id == sid {
            guard let watch = watches[sid] else { return }
            switch frame.type {
            case .chunk:
                guard t.credit > 0, frame.payload.count <= 16385, frame.seq == watch.nextSeq, frame.seq < .max - 1 else {
                    abortTerminal(sid, TerminalFailure.invalid)
                    return
                }
                terminalWatchState?.credit -= 1
            case .end:
                guard frame.seq == watch.nextSeq, frame.payload.isEmpty else { abortTerminal(sid, TerminalFailure.invalid); return }
            case .error: abortTerminal(sid, Self.decodeError(frame.payload)); return
            default: abortTerminal(sid, TerminalFailure.invalid); return
            }
        }
        switch frame.type {
        case .pong:
            awaitingPong = nil
            pongDeadlineTask?.cancel()
            pongDeadlineTask = nil
        case .ping:
            try? enqueue(CompanionFrame(type: .pong, streamId: 0, seq: frame.seq, payload: frame.payload))
        case .res:
            if pending[sid] != nil {
                finishCall(sid, with: .success(frame.payload))
            }
        case .chunk:
            if var call = pending[sid] {
                guard frame.seq == call.nextSeq else {
                    finishCall(sid, with: .failure(CompanionRPCError(code: CompanionRPCError.invalidResponse, message: "Chunk out of order")))
                    sendCancel(sid)
                    return
                }
                guard call.assembled.count + frame.payload.count <= CompanionFramingConstants.maxLogicalUnaryResponseBytes else {
                    finishCall(sid, with: .failure(CompanionRPCError(code: CompanionRPCError.responseTooLarge, message: "Response is larger than 1 MiB")))
                    sendCancel(sid)
                    return
                }
                call.assembled.append(frame.payload)
                call.nextSeq &+= 1
                pending[sid] = call
                chunkTaken(sid)
            } else if var watch = watches[sid] {
                // B3: a watch's chunks arrive in order; a gap means something was lost, so the watch ends.
                guard frame.seq == watch.nextSeq else {
                    removeWatch(sid)?.continuation.finish(throwing: CompanionRPCError(
                        code: CompanionRPCError.invalidResponse, message: "Live records out of order"
                    ))
                    sendCancel(sid)
                    return
                }
                watch.nextSeq &+= 1
                watches[sid] = watch
                // Credit goes back as the consumer takes chunks (watchChunkTaken), not on arrival.
                watch.continuation.yield(frame.payload)
            }
        case .end:
            if let call = pending[sid] {
                finishCall(sid, with: .success(call.assembled))
            } else if let watch = removeWatch(sid) {
                watch.continuation.finish()
            }
        case .error:
            let error = Self.decodeError(frame.payload)
            if sid == 0 {
                // Session-level: the Mac ends this session (contract §2.2).
                switch error.code {
                case CompanionStreamZeroCode.deviceRevoked, CompanionStreamZeroCode.accountRevoked:
                    connectionLost(generation: gen, end: .refused(reason: error.code))
                case CompanionStreamZeroCode.rekey:
                    connectionLost(generation: gen, end: .rekey)
                default:
                    connectionLost(generation: gen, end: .lost)
                }
                return
            }
            if pending[sid] != nil {
                finishCall(sid, with: .failure(error))
            } else if let watch = removeWatch(sid) {
                watch.continuation.finish(throwing: error)
            }
            // An encrypted `standing_revoked` is the Mac's verdict on this account: the session is over (A7).
            if error.code == CompanionRPCError.standingRevoked {
                connectionLost(generation: gen, end: .refused(reason: CompanionStreamZeroCode.accountRevoked))
            }
        case .req, .reqChunk, .credit, .cancel, .termIn:
            break
        }
    }

    /// Keep one queue entry per stream. A held batch still belongs to its
    /// consumer until enqueue succeeds, including when both batches are owed.
    private func chunkTaken(_ sid: UInt32) {
        ungranted[sid, default: 0] += 1
        guard ungranted[sid] == CompanionWire.creditBatch else { return }
        creditQueue.append(sid)
        drainTransmit()
    }

    private func queueRequest(_ frames: [CompanionFrame]) {
        requestQueue.append(contentsOf: frames)
        drainTransmit()
    }

    private func sendNextRequest() throws -> Bool {
        guard let frame = requestQueue.first else { return false }
        do { try enqueue(frame) }
        catch TerminalFailure.slow { return false }
        lastStartedStream = frame.streamId
        requestQueue.removeFirst()
        requestTurn = false
        return true
    }

    private func sendNextCredit() throws -> Bool {
        let batch = CompanionWire.creditBatch
        for _ in 0..<creditQueue.count {
            let sid = creditQueue.removeFirst()
            guard let owed = ungranted[sid], owed >= batch else { continue }
            do {
                try enqueue(CompanionFrame.creditFrame(streamId: sid, grant: batch))
            } catch TerminalFailure.slow {
                // A throttled terminal must not hold up another watch.
                creditQueue.append(sid)
                continue
            }
            ungranted[sid] = owed - batch
            if terminalWatchState?.id == sid { terminalWatchState?.credit += Int(batch) }
            if owed - batch >= batch { creditQueue.append(sid) }
            requestTurn = true
            return true
        }
        return false
    }

    /// Alternate successful frames across refills. Either side can use a turn
    /// the other cannot afford. Never defer terminal input or urgent controls.
    private func drainTransmit() {
        while !requestQueue.isEmpty || !creditQueue.isEmpty {
            do {
                if requestTurn {
                    if try sendNextRequest() || sendNextCredit() { continue }
                } else if try sendNextCredit() || sendNextRequest() { continue }
            } catch {
                connectionLost(generation: generation, end: .lost)
                return
            }
            break
        }
        guard !requestQueue.isEmpty || !creditQueue.isEmpty, transmitRetry == nil else { return }
        let gen = generation, sleeper = sleep
        transmitRetry = Task { [weak self] in
            do { try await sleeper(.milliseconds(100)) } catch { return }
            await self?.retryTransmit(gen)
        }
    }

    private func retryTransmit(_ gen: UInt64) {
        guard gen == generation else { return }
        transmitRetry = nil
        drainTransmit()
    }

    private func discardQueuedFrames(_ sid: UInt32) {
        ungranted.removeValue(forKey: sid)
        creditQueue.removeAll { $0 == sid }
        requestQueue.removeAll { $0.streamId == sid }
    }

    private func sendCancel(_ sid: UInt32) {
        // Cancelling an entirely unsent request must not use a control token.
        guard sid <= lastStartedStream else { return }
        try? enqueue(CompanionFrame(type: .cancel, streamId: sid, seq: 0))
    }

    /// Resumes a pending call exactly once: it is removed before it is resumed.
    private func finishCall(_ sid: UInt32, with result: Result<Data, Error>) {
        guard let call = pending.removeValue(forKey: sid) else { return }
        discardQueuedFrames(sid)
        call.deadline.cancel()
        call.continuation.resume(with: result)
        slotFreed()
    }

    private func expireCall(_ sid: UInt32, generation gen: UInt64, after limit: Duration) {
        guard gen == generation, pending[sid] != nil else { return }
        let seconds = max(1, Int(limit.components.seconds))
        finishCall(sid, with: .failure(CompanionRPCError(
            code: CompanionRPCError.deadlineExceeded, message: "No answer within \(seconds) second\(seconds == 1 ? "" : "s")"
        )))
        sendCancel(sid)
    }

    private func cancelCall(_ sid: UInt32, generation gen: UInt64) {
        guard gen == generation, pending[sid] != nil else { return }
        finishCall(sid, with: .failure(CancellationError()))
        sendCancel(sid)
    }

    private func endWatch(_ sid: UInt32, generation gen: UInt64) {
        guard gen == generation, removeWatch(sid) != nil else { return }
        sendCancel(sid)
    }

    private func connectionLost(generation gen: UInt64, end: CompanionSessionEnd) {
        guard gen == generation, session != nil else { return }
        let confirmed = confirmedGeneration == gen
        let error: Error
        if case .refused(let reason) = end {
            error = CompanionConnectionError.refused(reason)
        } else {
            error = CompanionConnectionError.closed
        }
        teardown(error)
        if case .refused(let reason) = end {
            setReconnectState(.terminal(.refused(reason)))
        } else if confirmed {
            setReconnectState(.offline(.generic))
        }
        if confirmed { onSessionEnd?(end) }
    }

    /// Bumps the generation, stops every task, and fails every pending call and watch exactly once.
    /// Tears down only if the current session is still the one made at `gen` (a stale attempt never closes a newer one).
    private func teardown(_ error: Error, ifGeneration gen: UInt64) {
        guard gen == generation else { return }
        teardown(error)
    }

    private func teardown(_ error: Error) {
        returnProbe?.cancel()
        returnProbe = nil
        terminalWatchState?.end.error = error
        terminalWatchState?.writer.cancel()
        terminalWatchState?.flush?.cancel()
        terminalWatchState = nil
        generation &+= 1
        lastConnect = nil
        lastConnectGeneration = nil
        confirmedGeneration = nil
        replayTask?.cancel()
        replayTask = nil
        readerTask?.cancel()
        writerTask?.cancel()
        pingTask?.cancel()
        pongDeadlineTask?.cancel()
        readerTask = nil
        writerTask = nil
        pingTask = nil
        pongDeadlineTask = nil
        awaitingPong = nil
        outbox?.finish()
        outbox = nil
        socket?.close()
        socket = nil
        session?.close()
        session = nil
        ungranted = [:]
        creditQueue.removeAll()
        requestQueue.removeAll()
        lastStartedStream = 0
        requestTurn = true
        transmitRetry?.cancel()
        transmitRetry = nil

        let calls = pending
        pending = [:]
        for (_, call) in calls {
            call.deadline.cancel()
            call.continuation.resume(throwing: error)
        }
        let streams = watches
        watches = [:]
        for (_, stream) in streams {
            stream.continuation.finish(throwing: error)
        }
        let waiters = slotWaiters
        slotWaiters = []
        for waiter in waiters {
            waiter.continuation.resume(throwing: CompanionConnectionError.closed)
        }
    }

    static func decodeError(_ payload: Data) -> CompanionRPCError {
        struct Body: Decodable {
            let code: String?
            let message: String?
        }
        let body = try? JSONDecoder().decode(Body.self, from: payload)
        return CompanionRPCError(code: body?.code ?? "unknown", message: body?.message ?? "")
    }

    private static func withDeadline<T: Sendable>(
        _ limit: Duration,
        sleep: @escaping CompanionSleep,
        onTimeout: @escaping @Sendable () -> Void,
        _ operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask { try await operation() }
            group.addTask {
                try await sleep(limit)
                onTimeout()
                throw CompanionConnectionError.unreachable(.generic)
            }
            defer { group.cancelAll() }
            guard let first = try await group.next() else { throw CompanionConnectionError.closed }
            return first
        }
    }
}

// MARK: - Pairing link

/// The encrypted channel of one pairing socket after msg2: frames out through one ordered writer, frames in read
/// until the answer on a given stream. Pings keep relay and Mac from seeing silence while the owner compares codes.
final class PairingLink: @unchecked Sendable {
    private let socket: any CompanionSocket
    private let session: NoiseTransportSession
    private let lock = NSLock()
    private let outbox: AsyncStream<Data>.Continuation
    private let writer: Task<Void, Never>
    private var keepalive: Task<Void, Never>?
    private var pingSeq: UInt32 = 0
    /// Answers that arrived for a stream nobody is awaiting yet.
    private var parked: [UInt32: Result<Data, Error>] = [:]

    init(socket: any CompanionSocket, session: NoiseTransportSession) {
        self.socket = socket
        self.session = session
        let (stream, continuation) = AsyncStream<Data>.makeStream(bufferingPolicy: .unbounded)
        outbox = continuation
        writer = Task {
            for await ciphertext in stream {
                do { try await socket.send(ciphertext) } catch { socket.close(); return }
            }
        }
    }

    /// Encrypts and queues under one lock, so nonce order is queue order even when the keepalive and a request send at
    /// once (yielding outside the lock let nonce N+1 be queued before N, which the Mac can't decrypt).
    func send(_ frame: CompanionFrame) throws {
        let plaintext = try frame.encode()
        try lock.withLock {
            let ciphertext = try session.encrypt(plaintext)
            outbox.yield(ciphertext)
        }
    }

    func startKeepalive(every interval: Duration, sleep: @escaping CompanionSleep) {
        let task = Task { [weak self] in
            while !Task.isCancelled {
                do { try await sleep(interval) } catch { return }
                guard !Task.isCancelled, let self else { return }
                self.ping()
            }
        }
        lock.withLock { keepalive = task }
    }

    private func ping() {
        let seq = lock.withLock { () -> UInt32 in
            pingSeq &+= 1
            return pingSeq
        }
        try? send(CompanionFrame(type: .ping, streamId: 0, seq: seq, payload: Data(count: 8)))
    }

    /// Reads frames until `stream` gets its RES (returned) or ERROR (thrown as a pairing error). PINGs are answered,
    /// PONGs and frames of unknown types skipped. Anything else (a bad frame, a close) throws.
    func awaitAnswer(on stream: UInt32) async throws -> Data {
        if let early = lock.withLock({ parked.removeValue(forKey: stream) }) { return try early.get() }
        while true {
            let ciphertext = try await socket.receive()
            let plaintext = try lock.withLock { try session.decrypt(ciphertext) }
            let frame: CompanionFrame
            do {
                frame = try CompanionFrame.decode(plaintext)
            } catch CompanionFramingError.unknownFrameType {
                continue
            }
            switch frame.type {
            case .ping:
                try? send(CompanionFrame(type: .pong, streamId: 0, seq: frame.seq, payload: frame.payload))
            case .res where frame.streamId == stream:
                return frame.payload
            case .error where frame.streamId == stream || frame.streamId == 0:
                throw CompanionPairingError(code: CompanionRelayClient.decodeError(frame.payload).code)
            case .res:
                lock.withLock { parked[frame.streamId] = .success(frame.payload) }
            default:
                continue
            }
        }
    }

    func stop() {
        lock.withLock { keepalive?.cancel() }
        outbox.finish()
    }
}

/// Pulls one watch's arrived chunks for its consumer, reporting each one taken (which grants the Mac its credit).
/// Only ever iterated by one consumer at a time (the returned stream's), so the iterator is never shared.
private final class WatchPull: @unchecked Sendable {
    private var iterator: AsyncThrowingStream<Data, Error>.Iterator
    private let taken: @Sendable () async -> Void

    init(_ arrived: AsyncThrowingStream<Data, Error>, taken: @escaping @Sendable () async -> Void) {
        iterator = arrived.makeAsyncIterator()
        self.taken = taken
    }

    func next() async throws -> Data? {
        guard let chunk = try await iterator.next() else { return nil }
        await taken()
        return chunk
    }
}

// Terminal operations share this actor's Noise generation, stream slots, encryption order and cancellation.
extension CompanionRelayClient {
    public func terminalGeneration() throws -> UInt64 {
        guard acceptTerminals, liveSession?.hello.features?.contains("terminals.v1") == true else {
            throw TerminalFailure.unavailable
        }
        return generation
    }

    private func checkTerminal(_ gen: UInt64) throws {
        try Task.checkCancellation()
        guard gen == generation, try terminalGeneration() == gen else { throw TerminalFailure.closed }
    }

    public func terminalList(_ gen: UInt64) async throws -> PhoneTerminalList {
        try checkTerminal(gen)
        let result = try await call("terminal.list.v1", params: EmptyParams(), as: PhoneTerminalList.self)
        try checkTerminal(gen)
        guard Set(result.terminals.map(\.terminal)).count == result.terminals.count,
              Set(result.projects.map(\.project)).count == result.projects.count,
              result.terminals.allSatisfy({ $0.terminal.isTerminalID }) else { throw TerminalFailure.invalid }
        return result
    }

    public func terminalSettings(_ gen: UInt64) async throws -> TerminalSettings {
        try checkTerminal(gen)
        guard liveSession?.hello.features?.contains(TerminalSettings.feature) == true else { throw TerminalFailure.unavailable }
        let current = try await call(TerminalSettings.feature, params: EmptyParams(), as: TerminalSettings.self)
        try checkTerminal(gen)
        guard current.level != .inherit, current.revision >= 0, !current.principal.isEmpty,
              Set(current.projects.map(\.id)).count == current.projects.count else { throw TerminalFailure.invalid }
        return current
    }

    public func saveTerminalSettings(_ gen: UInt64, edit: TerminalSettings.Edit,
                                     challenge: String? = nil, assertion: WebAuthnAssertion? = nil) async throws -> ApprovalChallengeResponse? {
        struct Request: Encodable {
            let edit: TerminalSettings.Edit
            let challenge: String?
            let assertion: WebAuthnAssertion?
        }
        struct Reply: Decodable, Sendable {
            let saved: Bool
            let approval: ApprovalChallengeResponse?
            let edit: TerminalSettings.Edit?
        }
        try checkTerminal(gen)
        guard liveSession?.hello.features?.contains(TerminalSettings.feature) == true else { throw TerminalFailure.unavailable }
        let request = Request(edit: edit, challenge: challenge, assertion: assertion)
        let reply = try await call("terminal.save.v1", params: request, as: Reply.self)
        try checkTerminal(gen)
        if reply.saved { return nil }
        guard challenge == nil, assertion == nil, reply.edit == edit, let approval = reply.approval,
              approval.verb == "terminal", approval.rpId == "toolroll.dev", approval.userVerification == "required",
              !approval.allowCredentials.isEmpty, !approval.challenge.isEmpty else { throw TerminalFailure.invalid }
        return approval
    }

    public func terminalChallenge(_ gen: UInt64, project: String, task: String?, run: Int?,
                                  terminal: String? = nil, attachment: String? = nil, epoch: UInt64? = nil) async throws -> PhoneTerminalReview {
        struct Params: Encodable {
            let action: String
            let project, task: String?
            let run: Int?
            let terminal, attachment: String?
            let epoch: UInt64?
        }
        try checkTerminal(gen)
        let start = terminal == nil
        let p = Params(action: start ? "start-and-control" : "control", project: start ? project : nil,
                       task: start ? task : nil, run: start ? run : nil, terminal: terminal, attachment: attachment, epoch: epoch)
        let r = try await call("terminal.challenge.v1", params: p, as: PhoneTerminalReview.self)
        try checkTerminal(gen)
        let b = r.binding, s = r.scope
        guard b.verb == "terminal", b.action == p.action, s.action == b.action, b.terminal == s.terminal,
              s.terminal.isTerminalID, b.operation.isTerminalID, b.scopeDigest.utf8.count == 64,
              s.project == project, s.task == task, s.run == run, s.attachment == attachment, s.epoch == epoch,
              s.hardSeconds == 300, s.idleSeconds == 60, r.rpId == "toolroll.dev",
              !r.allowCredentials.isEmpty, r.userVerification == "required",
              start ? (s.program == "shell" && s.revision?.isEmpty == false) : (terminal == s.terminal && s.occupied != nil)
        else { throw TerminalFailure.controlChanged }
        return r
    }

    public func terminalCommit(_ gen: UInt64, review: PhoneTerminalReview, assertion: WebAuthnAssertion) async throws -> PhoneTerminalReceipt {
        struct Params: Encodable {
            let operation, scopeDigest, challenge: String
            let assertion: WebAuthnAssertion
        }
        try checkTerminal(gen)
        let b = review.binding
        let params = Params(operation: b.operation, scopeDigest: b.scopeDigest, challenge: review.challenge, assertion: assertion)
        let receipt = try await call("terminal.commit.v1", params: params, as: PhoneTerminalReceipt.self)
        try checkTerminal(gen)
        return try checkedReceipt(receipt, b)
    }

    public func terminalOperation(_ gen: UInt64, binding: PhoneTerminalReview.Binding) async throws -> PhoneTerminalReceipt {
        try checkTerminal(gen)
        let receipt = try await call("terminal.operation.v1", params: ["operation": binding.operation], as: PhoneTerminalReceipt.self)
        try checkTerminal(gen)
        return try checkedReceipt(receipt, binding)
    }

    private func checkedReceipt(_ receipt: PhoneTerminalReceipt, _ b: PhoneTerminalReview.Binding) throws -> PhoneTerminalReceipt {
        guard receipt.operation == b.operation, receipt.action == b.action, receipt.terminal == b.terminal else { throw TerminalFailure.unknown }
        return receipt
    }

    /// At most 16 unconsumed 16 KiB records, including the one at the renderer. No second byte queue.
    public func terminalWatch(_ gen: UInt64, id: String, operation: String?, token: UUID, retainRevision: Int? = nil,
                              consume: @escaping @MainActor @Sendable (TerminalEvent) async throws -> Void) async throws {
        try checkTerminal(gen)
        guard terminalWatchState == nil, watches.count < CompanionWire.maxWatches, openStreams < CompanionWire.maxStreams else {
            throw CompanionRPCError(code: CompanionRPCError.tooManyStreams, message: "Too many live views")
        }
        struct Attach: Encodable {
            let terminal: String
            let operation: String?
            let retainRevision: Int?
        }
        let params = Attach(terminal: id, operation: operation, retainRevision: retainRevision)
        let sid = allocateStreamId()
        let request = try JSONEncoder().encode(RPCRequest(method: "terminal.attach.v1", params: params))
        let frames = try CompanionFrame.splitRequest(streamId: sid, payload: request)
        let (records, continuation) = AsyncThrowingStream<Data, Error>.makeStream(bufferingPolicy: .bufferingOldest(16))
        let end = TerminalEnd()
        terminalWatchState = TerminalWatchState(end: end, id: sid, token: token, wire: .init(terminal: id))
        watches[sid] = WatchState(continuation: continuation)
        defer { cancelTerminal(token) }
        queueRequest(frames)
        for try await data in records {
            try checkTerminal(gen)
            let previous = terminalWatchState?.wire.epoch
            guard terminalWatchState?.token == token, let event = try terminalWatchState?.wire.read(data) else {
                throw end.error ?? TerminalFailure.closed
            }
            if previous != terminalWatchState?.wire.epoch || terminalWatchState?.wire.writing == false {
                if terminalWatchState?.writer.valid == true {
                    terminalWatchState?.writer.cancel()
                    terminalWatchState?.flush?.cancel()
                    terminalWatchState?.flush = nil
                    terminalWatchState?.group = Data()
                    terminalWatchState?.permit = nil
                }
                if terminalWatchState?.wire.writing == true { terminalWatchState?.writer = TerminalPermit() }
            }
            try await consume(event)
            guard terminalWatchState?.token == token else { throw end.error ?? TerminalFailure.closed }
            if watches[sid] != nil { chunkTaken(sid) }
        }
        guard terminalWatchState?.token == token, terminalWatchState?.wire.finished == true else { throw TerminalFailure.closed }
    }

    public func cancelTerminal(_ token: UUID) {
        guard let t = terminalWatchState, t.token == token else { return }
        t.writer.cancel()
        t.flush?.cancel()
        terminalWatchState = nil
        guard let watch = removeWatch(t.id) else { return }
        var wire = t.wire
        if wire.writing,
           let frame = try? wire.send(.release, stream: t.id, epoch: wire.epoch, now: now()) {
            try? enqueue(frame)
        }
        sendCancel(t.id)
        watch.continuation.finish(throwing: CancellationError())
    }

    public func terminalSend(_ gen: UInt64, token: UUID, epoch: UInt64, command: TerminalCommand,
                             permit: TerminalPermit, paste: Bool = false) throws {
        try checkTerminal(gen)
        guard permit.valid, let t = terminalWatchState, t.token == token,
              watches[t.id] != nil, t.wire.epoch == epoch else { throw TerminalFailure.closed }
        let hasFlush = t.flush != nil
        if case .input(let text) = command, !paste, hostedTerminal && (budget.groupTyping || hasFlush) {
            let samePermit = t.permit == nil ? true : t.permit === permit
            guard t.group.count + text.utf8.count <= 16384, samePermit else {
                abortTerminal(t.id, TerminalFailure.slow)
                throw TerminalFailure.slow
            }
            terminalWatchState?.group.append(contentsOf: text.utf8)
            terminalWatchState?.permit = permit
            if t.flush == nil {
                terminalWatchState?.flush = Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(167))
                    if !Task.isCancelled { await self?.flushTerminal(token, epoch: epoch) }
                }
            }
            return
        }
        if case .release = command {
            t.writer.cancel()
            t.flush?.cancel()
            terminalWatchState?.group = Data()
            terminalWatchState?.flush = nil
            terminalWatchState?.permit = nil
        } else if t.flush != nil {
            abortTerminal(t.id, TerminalFailure.slow)
            throw TerminalFailure.slow
        }
        do { try transmitTerminal(command, epoch: epoch, permit: permit) }
        catch TerminalFailure.slow {
            abortTerminal(t.id, TerminalFailure.slow)
            throw TerminalFailure.slow
        }
    }

    private func flushTerminal(_ token: UUID, epoch: UInt64) {
        guard let t = terminalWatchState, t.token == token, let permit = t.permit else { return }
        terminalWatchState?.group = Data()
        terminalWatchState?.flush = nil
        terminalWatchState?.permit = nil
        do { try transmitTerminal(.input(String(decoding: t.group, as: UTF8.self)), epoch: epoch, permit: permit) }
        catch { abortTerminal(t.id, error) }
    }

    private func transmitTerminal(_ command: TerminalCommand, epoch: UInt64, permit: TerminalPermit) throws {
        guard permit.valid, let sid = terminalWatchState?.id, watches[sid] != nil,
              let frame = try terminalWatchState?.wire.send(command, stream: sid, epoch: epoch, now: now()) else {
            throw TerminalFailure.stopped
        }
        if frame.payload.first != 3, !requestQueue.isEmpty { throw TerminalFailure.slow }
        try enqueue(frame, permit: frame.payload.first == 3 ? nil : permit)
    }

    private func abortTerminal(_ sid: UInt32, _ error: Error) {
        guard terminalWatchState?.id == sid else { return }
        terminalWatchState?.end.error = error
        terminalWatchState?.writer.cancel()
        terminalWatchState?.flush?.cancel()
        terminalWatchState = nil
        removeWatch(sid)?.continuation.finish(throwing: error)
        sendCancel(sid)
    }
}
