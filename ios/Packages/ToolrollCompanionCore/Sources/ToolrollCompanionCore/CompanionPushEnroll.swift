import CryptoKit
import Foundation
#if os(iOS)
import DeviceCheck
#endif

/// Supply the approved gateway, paired Mac's Ed25519 key, APNs callback bytes
/// and DCAppAttestService key ID. Send requests without following redirects.
public struct CompanionPushEnroll: Sendable {
    public enum Environment: String, Sendable { case production, sandbox }
    public enum Failure: Error { case invalidTarget, invalidChallenge, invalidEvidence, unsupported }
    public struct Challenge: Decodable, Sendable {
        public let challenge: String
        public let exp: Int64
    }
    public struct Grant: Decodable, Sendable {
        public let cap: String
        public let exp: Int64
        /// Keep on the phone with the App Attest key ID for later renewals.
        public let keyReceipt: String
    }
    public enum Proof: Sendable {
        case initial(attestation: Data)
        case renewal(keyReceipt: String)
    }

    private let endpoint: URL
    private let host: String
    private let environment: Environment
    private let relayMachinePub: String
    private let deviceToken: String
    private let keyId: String

    public init(origin: String, environment: Environment, relayMachinePub: Data, deviceToken: Data, keyId: String) throws {
        guard let url = URL(string: origin), let host = url.host, Self.isValidHost(host),
              origin == "https://" + host,
              relayMachinePub.count == 32, relayMachinePub.contains(where: { $0 != 0 }),
              (32...128).contains(deviceToken.count),
              let key = Data(base64Encoded: keyId), key.count == 32, key.base64EncodedString() == keyId
        else { throw Failure.invalidTarget }
        self.endpoint = url.appending(path: "v1/ios/enroll")
        self.host = host
        self.environment = environment
        self.relayMachinePub = CompanionRelayAuth.base64UrlEncode(relayMachinePub)
        self.deviceToken = CompanionPushHex.hexString(from: deviceToken)
        self.keyId = keyId
    }

    private static func isValidHost(_ host: String) -> Bool {
        guard !host.isEmpty, host.utf8.count <= 253, host == host.lowercased() else { return false }
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        guard labels.count >= 2, let tld = labels.last, tld.contains(where: { $0.isLetter }) else { return false }
        return labels.allSatisfy { label in
            label.range(of: #"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"#, options: .regularExpression) != nil
        }
    }

    private static func isValidKeyReceipt(_ receipt: String) -> Bool {
        (1..<512).contains(receipt.utf8.count) &&
            receipt.range(of: #"^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil
    }

    private func post(_ url: URL, fields: [String: String]) throws -> URLRequest {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        var body = fields
        body["relayMachinePub"] = relayMachinePub
        body["deviceToken"] = deviceToken
        body["keyId"] = keyId
        request.httpBody = try JSONEncoder().encode(body)
        return request
    }

    public func challengeRequest() throws -> URLRequest {
        try post(endpoint.appending(path: "challenge"), fields: [:])
    }

    public func clientDataHash(_ challenge: Challenge, now: Date = Date()) throws -> Data {
        let value = challenge.challenge
        guard value.utf8.count == 87,
              value.range(of: #"^[0-9]{10}\.[A-Za-z0-9_-]{32}\.[A-Za-z0-9_-]{43}$"#, options: .regularExpression) != nil,
              let issued = Int64(value.prefix(10)), challenge.exp == issued + 60,
              challenge.exp > Int64(now.timeIntervalSince1970)
        else { throw Failure.invalidChallenge }
        let fields = ["toolroll-push-enroll-v1", host, environment.rawValue, "R2LSGQ532L", "dev.toolroll.ios",
                      keyId, relayMachinePub, deviceToken, value]
        return Data(SHA256.hash(data: Data(fields.joined(separator: "\0").utf8)))
    }

    public func enrollmentRequest(_ challenge: Challenge, proof: Proof, assertion: Data, now: Date = Date()) throws -> URLRequest {
        _ = try clientDataHash(challenge, now: now)
        guard (1...3072).contains(assertion.count) else { throw Failure.invalidEvidence }
        var fields = ["challenge": challenge.challenge, "assertion": assertion.base64EncodedString()]
        switch proof {
        case .initial(let attestation):
            guard (1...18432).contains(attestation.count) else { throw Failure.invalidEvidence }
            fields["attestation"] = attestation.base64EncodedString()
        case .renewal(let receipt):
            guard Self.isValidKeyReceipt(receipt) else { throw Failure.invalidEvidence }
            fields["keyReceipt"] = receipt
        }
        return try post(endpoint, fields: fields)
    }

    public func parseGrant(_ data: Data, now: Date = Date()) throws -> Grant {
        guard let grant = try? JSONDecoder().decode(Grant.self, from: data) else { throw Failure.invalidEvidence }
        let nowSec = Int64(now.timeIntervalSince1970)
        guard grant.cap.range(of: #"^[A-Za-z0-9_-]{64,2048}$"#, options: .regularExpression) != nil,
              grant.exp > nowSec, grant.exp <= nowSec + 31 * 86_400 + 60,
              Self.isValidKeyReceipt(grant.keyReceipt)
        else { throw Failure.invalidEvidence }
        return grant
    }

    #if os(iOS)
    public func signedRequest(_ challenge: Challenge, keyReceipt: String? = nil) async throws -> URLRequest {
        let service = DCAppAttestService.shared
        guard service.isSupported else { throw Failure.unsupported }
        if let keyReceipt, !Self.isValidKeyReceipt(keyReceipt) { throw Failure.invalidEvidence }
        let hash = try clientDataHash(challenge)
        let proof: Proof
        if let keyReceipt {
            proof = .renewal(keyReceipt: keyReceipt)
        } else {
            proof = .initial(attestation: try await service.attestKey(keyId, clientDataHash: hash))
        }
        let assertion = try await service.generateAssertion(keyId, clientDataHash: hash)
        return try enrollmentRequest(challenge, proof: proof, assertion: assertion)
    }
    #endif
}
