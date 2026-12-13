import CryptoKit
import Foundation

enum BridgeError: Error {
    case refused, unavailable, signIn, keyUnavailable, changed
}

extension Data {
    init(cuHex text: String, count: Int) throws {
        let bytes = Array(text.utf8)
        guard bytes.count == count * 2 else { throw BridgeError.refused }
        func digit(_ c: UInt8) throws -> UInt8 {
            switch c {
            case 48...57: c - 48
            case 97...102: c - 87
            default: throw BridgeError.refused
            }
        }
        self.init(capacity: count)
        for i in stride(from: 0, to: bytes.count, by: 2) {
            append(try digit(bytes[i]) << 4 | digit(bytes[i + 1]))
        }
    }

    var cuHex: String { map { String(format: "%02x", $0) }.joined() }
}

struct ComputerUseLines {
    private var partial = Data()

    mutating func append(_ byte: UInt8) throws -> Data? {
        if byte == 10 {
            guard !partial.isEmpty else { throw BridgeError.refused }
            defer { partial = Data() }
            return partial
        }
        guard (32...126).contains(byte), partial.count < 2048 else { throw BridgeError.refused }
        partial.append(byte)
        return nil
    }
}

struct ComputerUseBridge {
    struct Identity {
        let peerId: String
        let sessionId: String
        let build: String
        let sign: (Data) throws -> Data
    }

    private struct Frame: Decodable {
        let type, incarnation, nonce, mac: String
        let id, replyId, timestamp: Int64
    }

    private let incarnation: String
    private let identity: Identity
    private var key: SymmetricKey
    private var nonce: String?
    private var next: Int64 = 1
    private(set) var connected = false

    init(incarnation: String, secret: String, identity: Identity) throws {
        guard incarnation.wholeMatch(of: /[a-zA-Z0-9.:-]{1,64}/) != nil,
              identity.peerId.wholeMatch(of: /[a-zA-Z0-9_-]{1,128}/) != nil,
              identity.sessionId.wholeMatch(of: /[1-9][0-9]{0,9}/) != nil,
              identity.build.wholeMatch(of: /[0-9a-f]{40}/) != nil else { throw BridgeError.refused }
        self.incarnation = incarnation
        self.identity = identity
        key = SymmetricKey(data: try Data(cuHex: secret, count: 32))
    }

    private func input(_ direction: String, _ type: String, _ nonce: String,
                       _ timestamp: Int64, _ id: Int64, _ reply: Int64) -> Data {
        Data(#"["cu.v1","\#(direction)","\#(type)","\#(incarnation)","\#(nonce)",\#(timestamp),\#(id),\#(reply)]"#.utf8)
    }

    mutating func answer(_ line: Data, now: Int64, acceptNonce: (String) -> Bool) throws -> Data {
        let frame = try JSONDecoder().decode(Frame.self, from: line)
        let type = next == 1 ? "challenge" : next == 2 ? "connected, no operations" : "ping"
        guard line.count <= 2048, !line.contains(92),
              String(decoding: line, as: UTF8.self).matches(of: /" *:/).count == 7,
              frame.type == type, frame.incarnation == incarnation,
              frame.id == next, frame.replyId == next - 1, frame.timestamp > 0,
              frame.timestamp > now - 3000, frame.timestamp < now + 3000,
              nonce == nil || nonce == frame.nonce else { throw BridgeError.refused }
        let challenge = try Data(cuHex: frame.nonce, count: 32)
        let mac = try Data(cuHex: frame.mac, count: 32)
        let message = input("console", type, frame.nonce, frame.timestamp, next, next - 1)
        guard HMAC<SHA256>.isValidAuthenticationCode(mac, authenticating: message, using: key)
        else { throw BridgeError.refused }

        var body: [String: Any] = ["incarnation": incarnation, "nonce": frame.nonce,
                                   "timestamp": now, "id": next, "replyId": next]
        let response = next == 1 ? "hello" : "pong"
        if next == 1 {
            guard acceptNonce(frame.nonce) else { throw BridgeError.refused }
            nonce = frame.nonce
            let transcript = challenge + Data((incarnation + identity.build).utf8)
            let signature = try identity.sign(transcript)
            key = HKDF<SHA256>.deriveKey(inputKeyMaterial: key, salt: challenge,
                info: Data("cu.v1/session".utf8) + transcript + signature, outputByteCount: 32)
            body["signature"] = signature.cuHex
            body["peerId"] = identity.peerId
            body["sessionId"] = identity.sessionId
            body["build"] = identity.build
        }
        body["type"] = response
        let reply = input("app", response, frame.nonce, now, next, next)
        body["mac"] = Data(HMAC<SHA256>.authenticationCode(for: reply, using: key)).cuHex
        connected = next >= 2
        next += 1
        return try JSONSerialization.data(withJSONObject: body) + Data([10])
    }
}
