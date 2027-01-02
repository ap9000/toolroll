import Foundation

public struct PairingQRPayload: Codable, Equatable, Sendable {
    public static let version = 2

    public let v: Int
    public let paths: [CompanionPath]
    public let machineId: String
    public let workspaceId: String
    public let macStaticPub: String
    public let pairSessionId: String
    public let pairPsk: String
    public let pairConnToken: String?
    public let expiresAtMs: Double?

    static let expirySkewMs: Double = 60_000
    static let maxLifetimeMs: Double = 3_600_000

    public var hostedPath: CompanionPath? { paths.first { $0.kind == .hosted } }

    public static let linkPrefix = "https://toolroll.dev/pair#"

    public static func parseLink(_ text: String, now: Date = Date()) throws -> PairingQRPayload {
        guard text.utf8.count <= 8192, text.hasPrefix(linkPrefix) else {
            throw PairingPayloadError.invalid("wrong pairing link")
        }
        let fragment = String(text.dropFirst(linkPrefix.count))
        guard let data = CompanionRelayAuth.base64UrlDecode(fragment),
              CompanionRelayAuth.base64UrlEncode(data) == fragment else {
            throw PairingPayloadError.invalid("bad pairing fragment")
        }
        let payload = try decode(data, now: now)
        guard let expiry = payload.expiresAtMs, expiry > now.timeIntervalSince1970 * 1000 else {
            throw PairingPayloadError.expired
        }
        return payload
    }

    public static func parse(_ text: String, now: Date = Date()) throws -> PairingQRPayload {
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.hasPrefix(linkPrefix) { return try parseLink(value, now: now) }
        return try decode(Data(value.utf8), now: now)
    }

    private static func decode(_ data: Data, now: Date) throws -> PairingQRPayload {
        struct Version: Decodable { let v: Int }
        guard let version = try? JSONDecoder().decode(Version.self, from: data) else {
            throw PairingPayloadError.invalid("not a pairing code")
        }
        if version.v < Self.version { throw PairingPayloadError.olderToolroll }
        if version.v > Self.version { throw PairingPayloadError.newerToolroll }
        let payload: PairingQRPayload
        do {
            payload = try JSONDecoder().decode(PairingQRPayload.self, from: data)
        } catch {
            throw PairingPayloadError.invalid("missing or malformed fields")
        }
        try payload.validate(now: now)
        return payload
    }

    public func validate(now: Date = Date()) throws {
        guard v == Self.version else { throw PairingPayloadError.invalid("wrong version") }
        try CompanionPathRules.validate(paths)
        let hasHosted = hostedPath != nil
        let hasToken = !(pairConnToken ?? "").isEmpty
        if hasHosted, !hasToken { throw PairingPayloadError.invalid("hosted path without pairConnToken") }
        if !hasHosted, pairConnToken != nil { throw PairingPayloadError.invalid("pairConnToken without a hosted path") }
        guard !machineId.isEmpty, !workspaceId.isEmpty, !pairSessionId.isEmpty else {
            throw PairingPayloadError.invalid("missing id")
        }
        if let expiresAtMs {
            guard expiresAtMs.isFinite else { throw PairingPayloadError.invalid("bad expiresAtMs") }
            let nowMs = now.timeIntervalSince1970 * 1000
            guard expiresAtMs >= nowMs - Self.expirySkewMs, expiresAtMs <= nowMs + Self.maxLifetimeMs else {
                throw PairingPayloadError.expired
            }
        }
        guard CompanionRelayAuth.base64UrlDecode(macStaticPub)?.count == 32,
              CompanionRelayAuth.base64UrlDecode(pairPsk)?.count == 32
        else { throw PairingPayloadError.invalid("bad key length") }
    }
}

public struct PairedWorkspaceRecord: Codable, Equatable, Sendable {
    public let workspaceId: String
    public let workspaceLabel: String
    public let machineId: String
    public let paths: [CompanionPath]
    public let macStaticPubBase64Url: String
    public let deviceId: String
    public let recoveryGeneration: String
    public let pairedAt: Date

    public init(
        workspaceId: String, workspaceLabel: String, machineId: String, paths: [CompanionPath],
        macStaticPubBase64Url: String, deviceId: String, recoveryGeneration: String, pairedAt: Date
    ) {
        self.workspaceId = workspaceId
        self.workspaceLabel = workspaceLabel
        self.machineId = machineId
        self.paths = paths
        self.macStaticPubBase64Url = macStaticPubBase64Url
        self.deviceId = deviceId
        self.recoveryGeneration = recoveryGeneration
        self.pairedAt = pairedAt
    }

    public func with(paths: [CompanionPath]) -> PairedWorkspaceRecord {
        PairedWorkspaceRecord(
            workspaceId: workspaceId, workspaceLabel: workspaceLabel, machineId: machineId, paths: paths,
            macStaticPubBase64Url: macStaticPubBase64Url, deviceId: deviceId,
            recoveryGeneration: recoveryGeneration, pairedAt: pairedAt
        )
    }
}
