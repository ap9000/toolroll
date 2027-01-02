import Foundation

public struct CompanionPath: Codable, Equatable, Hashable, Sendable {
    public enum Kind: String, Codable, Sendable {
        case direct
        case hosted
    }

    public let kind: Kind
    public let url: String

    public init(kind: Kind, url: String) {
        self.kind = kind
        self.url = url
    }

    public var host: String? { URLComponents(string: url)?.host }
}

public enum PairingPayloadError: Error, Equatable, Sendable {
    case olderToolroll
    case newerToolroll
    case expired
    case invalid(String)
}

public enum CompanionPathRules {
    public static let maxPaths = 5
    public static let maxDirect = 4
    public static let maxURLLength = 200

    public static func validate(_ paths: [CompanionPath]) throws {
        guard !paths.isEmpty else { throw PairingPayloadError.invalid("no paths") }
        guard paths.count <= maxPaths else { throw PairingPayloadError.invalid("more than \(maxPaths) paths") }
        let directCount = paths.filter { $0.kind == .direct }.count
        let hostedCount = paths.count - directCount
        guard directCount <= maxDirect else { throw PairingPayloadError.invalid("more than \(maxDirect) direct paths") }
        guard hostedCount <= 1 else { throw PairingPayloadError.invalid("more than one hosted path") }
        if hostedCount == 1, paths.last?.kind != .hosted {
            throw PairingPayloadError.invalid("hosted path is not last")
        }
        guard Set(paths.map(\.url)).count == paths.count else { throw PairingPayloadError.invalid("duplicate path") }
        for path in paths { try validate(path) }
    }

    public static func validate(_ path: CompanionPath) throws {
        switch path.kind {
        case .direct: try validateDirect(path.url)
        case .hosted: try validateHosted(path.url)
        }
    }

    private nonisolated(unsafe) static let directPattern =
        try! Regex(#"ws://([0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}):([1-9][0-9]{0,4})/v1/direct"#)
    private nonisolated(unsafe) static let hostedPattern =
        try! Regex(#"wss://([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::([1-9][0-9]{0,4}))?/v1/connect"#)
    private nonisolated(unsafe) static let loopbackPattern =
        try! Regex(#"ws://(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4})/v1/connect"#)

    static func validateDirect(_ url: String) throws {
        guard url.utf8.count <= maxURLLength else { throw PairingPayloadError.invalid("path URL too long") }
        guard let m = try? directPattern.wholeMatch(in: url),
              let host = m.output[1].substring, let port = m.output[2].substring
        else { throw PairingPayloadError.invalid("direct path is not ws://<IPv4>:<port>/v1/direct") }
        guard let octets = ipv4Octets(String(host)), isPrivateOrTailscale(octets) else {
            throw PairingPayloadError.invalid("direct host is not a private IPv4 address")
        }
        guard portAllowed(port) else { throw PairingPayloadError.invalid("direct port out of range") }
    }

    #if DEBUG
    static let allowsLoopbackHosted = true
    #else
    static let allowsLoopbackHosted = false
    #endif

    static func validateHosted(_ url: String) throws {
        guard url.utf8.count <= maxURLLength else { throw PairingPayloadError.invalid("path URL too long") }
        if let m = try? hostedPattern.wholeMatch(in: url) {
            if let port = m.output[2].substring, !portAllowed(port) {
                throw PairingPayloadError.invalid("hosted port out of range")
            }
            return
        }
        if allowsLoopbackHosted, let m = try? loopbackPattern.wholeMatch(in: url), let port = m.output[1].substring, portAllowed(port) {
            return
        }
        throw PairingPayloadError.invalid("hosted path is not wss://<host>/v1/connect")
    }

    private static func portAllowed(_ digits: Substring) -> Bool {
        guard let value = Int(digits) else { return false }
        return (1...65535).contains(value)
    }

    static func ipv4Octets(_ host: String) -> [UInt8]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var octets: [UInt8] = []
        for part in parts {
            guard (1...3).contains(part.count), part.allSatisfy({ $0.isASCII && $0.isNumber }),
                  part.count == 1 || part.first != "0",
                  let value = Int(part), value <= 255
            else { return nil }
            octets.append(UInt8(value))
        }
        return octets
    }

    static func isPrivateOrTailscale(_ o: [UInt8]) -> Bool {
        guard o.count == 4 else { return false }
        if o[0] == 10 { return true }
        if o[0] == 172, (16...31).contains(o[1]) { return true }
        if o[0] == 192, o[1] == 168 { return true }
        if o[0] == 100, (64...127).contains(o[1]) { return true }
        return false
    }

    public static func healthURL(forDirect url: String) -> URL? {
        guard var c = URLComponents(string: url), c.scheme == "ws" else { return nil }
        c.scheme = "http"
        c.percentEncodedPath = "/v1/health"
        c.query = nil
        return c.url
    }

    public static func directSocketURL(_ url: String, role: String, id: String) -> URL? {
        guard var c = URLComponents(string: url) else { return nil }
        c.queryItems = [URLQueryItem(name: "role", value: role), URLQueryItem(name: "id", value: id)]
        return c.url
    }
}

public typealias CompanionHealthProbe = @Sendable (_ healthURL: URL, _ timeout: Duration) async -> String?

public enum URLSessionHealthProbe {
    private static let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.waitsForConnectivity = false
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.urlCache = nil
        config.httpCookieStorage = nil
        return URLSession(configuration: config)
    }()

    private struct Health: Decodable {
        let machineId: String?
    }

    @Sendable
    public static func probe(_ url: URL, timeout: Duration) async -> String? {
        let seconds = Double(timeout.components.seconds) + Double(timeout.components.attoseconds) / 1e18
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: seconds)
        request.httpMethod = "GET"
        guard let (data, response) = try? await session.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200,
              data.count <= 4096,
              let health = try? JSONDecoder().decode(Health.self, from: data)
        else { return nil }
        return health.machineId
    }
}
