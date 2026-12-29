import Foundation

// MARK: - Shared Browser Control & Remote Takeover (`browser.v1`, ADR 0007)

public enum BrowserFeature {
    public static let word = "browser.v1"

    public static func supported(_ features: [String]?) -> Bool {
        features?.contains(word) ?? false
    }
}

public struct BrowserSessionSummary: Codable, Equatable, Sendable, Identifiable, Hashable {
    public let id: String
    public let profile: String
    public let url: String
    public let origin: String
    public let title: String
    public let width: Int
    public let height: Int
    public let takeover: Bool
    public let takeoverReason: String?
    public let updatedAt: String

    public init(
        id: String, profile: String, url: String, origin: String, title: String,
        width: Int = 1280, height: Int = 820, takeover: Bool = false,
        takeoverReason: String? = nil, updatedAt: String = ""
    ) {
        self.id = id
        self.profile = profile
        self.url = url
        self.origin = origin
        self.title = title
        self.width = width
        self.height = height
        self.takeover = takeover
        self.takeoverReason = takeoverReason
        self.updatedAt = updatedAt
    }
}

public struct BrowserProfileInfo: Codable, Equatable, Sendable, Identifiable, Hashable {
    public let id: String
    public let label: String
    public let allowedOrigins: [String]
    public let activeSession: BrowserSessionSummary?

    public init(id: String, label: String, allowedOrigins: [String] = [], activeSession: BrowserSessionSummary? = nil) {
        self.id = id
        self.label = label
        self.allowedOrigins = allowedOrigins
        self.activeSession = activeSession
    }
}

public struct BrowserProfilesResponse: Codable, Equatable, Sendable {
    public let profiles: [BrowserProfileInfo]
    public let onePasswordAvailable: Bool

    public init(profiles: [BrowserProfileInfo], onePasswordAvailable: Bool) {
        self.profiles = profiles
        self.onePasswordAvailable = onePasswordAvailable
    }
}

public struct BrowserSessionResponse: Codable, Equatable, Sendable {
    public let session: BrowserSessionSummary
}

public struct BrowserFrame: Codable, Equatable, Sendable {
    public let id: String
    public let profile: String
    public let url: String
    public let origin: String
    public let title: String
    public let width: Int
    public let height: Int
    public let takeover: Bool
    public let takeoverReason: String?
    public let updatedAt: String
    public let mime: String
    public let data: String
    public let canGoBack: Bool
    public let canGoForward: Bool

    public init(
        id: String, profile: String, url: String, origin: String, title: String,
        width: Int, height: Int, takeover: Bool, takeoverReason: String?, updatedAt: String,
        mime: String, data: String, canGoBack: Bool, canGoForward: Bool
    ) {
        self.id = id
        self.profile = profile
        self.url = url
        self.origin = origin
        self.title = title
        self.width = width
        self.height = height
        self.takeover = takeover
        self.takeoverReason = takeoverReason
        self.updatedAt = updatedAt
        self.mime = mime
        self.data = data
        self.canGoBack = canGoBack
        self.canGoForward = canGoForward
    }
}

public struct BrowserFrameResponse: Codable, Equatable, Sendable {
    public let frame: BrowserFrame
}

public struct BrowserCredentialSummary: Codable, Equatable, Sendable, Identifiable, Hashable {
    public let id: String
    public let title: String
    public let vault: String
    public let domains: [String]
    public let hasOtp: Bool

    public init(id: String, title: String, vault: String, domains: [String], hasOtp: Bool) {
        self.id = id
        self.title = title
        self.vault = vault
        self.domains = domains
        self.hasOtp = hasOtp
    }
}

public struct BrowserCredentialsResponse: Codable, Equatable, Sendable {
    public let origin: String
    public let available: Bool
    public let items: [BrowserCredentialSummary]

    public init(origin: String, available: Bool, items: [BrowserCredentialSummary]) {
        self.origin = origin
        self.available = available
        self.items = items
    }
}

public struct BrowserCredentialFillResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let filled: String
    public let origin: String

    public init(ok: Bool, filled: String, origin: String) {
        self.ok = ok
        self.filled = filled
        self.origin = origin
    }
}

public struct BrowserCloseResponse: Codable, Equatable, Sendable {
    public let closed: Bool
}

/// A person's input to a session they have taken over (the Mac refuses it otherwise with `takeover_required`).
public enum BrowserInputCommand: Sendable {
    case tap(x: Double, y: Double)
    case scroll(x: Double, y: Double, deltaY: Double)
    /// `secure`: typed in the secure field, so the Mac masks it in every later agent snapshot.
    case text(String, secure: Bool = false)
    case key(String)
    case navigate(String)
    case back
    case forward
    case reload
}

public protocol BrowserDataSource: Sendable {
    func profiles() async throws -> BrowserProfilesResponse
    func open(profile: String, url: String?) async throws -> BrowserSessionSummary
    func frame(session: String, quality: Int) async throws -> BrowserFrame
    func input(session: String, command: BrowserInputCommand) async throws -> BrowserSessionSummary
    func setTakeover(session: String, active: Bool, reason: String?) async throws -> BrowserSessionSummary
    func close(session: String) async throws -> Bool
    func credentials(session: String) async throws -> BrowserCredentialsResponse
    func fillCredential(session: String, itemId: String, field: String) async throws -> BrowserCredentialFillResponse
}

public struct LiveBrowserSource: BrowserDataSource {
    private let client: CompanionRelayClient

    private let prove: (@Sendable (String, [String: String]) async throws -> String?)?
    public init(client: CompanionRelayClient, prove: (@Sendable (String, [String: String]) async throws -> String?)? = nil) {
        self.prove = prove
        self.client = client
    }

    private struct EmptyParams: Encodable, Sendable {}
    private struct OpenParams: Encodable, Sendable { let profile: String; let url: String? }
    private struct FrameParams: Encodable, Sendable { let session: String; let quality: Int }
    private struct SessionParams: Encodable, Sendable { let session: String }
    private struct TakeoverParams: Encodable, Sendable { let session: String; let active: Bool?; let reason: String?; let close: Bool? }
    private struct FillParams: Encodable, Sendable { let session: String; let itemId: String; let field: String }
    private struct InputParams: Encodable, Sendable {
        let session: String
        let kind: String
        let x: Double?
        let y: Double?
        let deltaY: Double?
        let text: String?
        let key: String?
        let url: String?
        var secure: Bool? = nil
        var secretProof: String? = nil
    }

    public func profiles() async throws -> BrowserProfilesResponse {
        try await client.call("browser.profiles", params: EmptyParams())
    }

    public func open(profile: String, url: String?) async throws -> BrowserSessionSummary {
        let res: BrowserSessionResponse = try await client.call("browser.open", params: OpenParams(profile: profile, url: url))
        return res.session
    }

    public func frame(session: String, quality: Int = 58) async throws -> BrowserFrame {
        let res: BrowserFrameResponse = try await client.call("browser.frame", params: FrameParams(session: session, quality: quality))
        return res.frame
    }

    public func input(session: String, command: BrowserInputCommand) async throws -> BrowserSessionSummary {
        var params: InputParams
        switch command {
        case .tap(let x, let y):
            params = InputParams(session: session, kind: "tap", x: x, y: y, deltaY: nil, text: nil, key: nil, url: nil)
        case .scroll(let x, let y, let deltaY):
            params = InputParams(session: session, kind: "scroll", x: x, y: y, deltaY: deltaY, text: nil, key: nil, url: nil)
        case .text(let text, let secure):
            params = InputParams(session: session, kind: "text", x: nil, y: nil, deltaY: nil, text: text, key: nil, url: nil, secure: secure ? true : nil)
            if secure { params.secretProof = try await prove?("browser.input", ["session": session, "text": text]) }
        case .key(let key):
            params = InputParams(session: session, kind: "key", x: nil, y: nil, deltaY: nil, text: nil, key: key, url: nil)
        case .navigate(let url):
            params = InputParams(session: session, kind: "navigate", x: nil, y: nil, deltaY: nil, text: nil, key: nil, url: url)
        case .back:
            params = InputParams(session: session, kind: "back", x: nil, y: nil, deltaY: nil, text: nil, key: nil, url: nil)
        case .forward:
            params = InputParams(session: session, kind: "forward", x: nil, y: nil, deltaY: nil, text: nil, key: nil, url: nil)
        case .reload:
            params = InputParams(session: session, kind: "reload", x: nil, y: nil, deltaY: nil, text: nil, key: nil, url: nil)
        }
        let res: BrowserSessionResponse = try await client.call("browser.input", params: params)
        return res.session
    }

    public func setTakeover(session: String, active: Bool, reason: String?) async throws -> BrowserSessionSummary {
        let res: BrowserSessionResponse = try await client.call("browser.takeover", params: TakeoverParams(session: session, active: active, reason: reason, close: nil))
        return res.session
    }

    public func close(session: String) async throws -> Bool {
        let res: BrowserCloseResponse = try await client.call("browser.takeover", params: TakeoverParams(session: session, active: nil, reason: nil, close: true))
        return res.closed
    }

    public func credentials(session: String) async throws -> BrowserCredentialsResponse {
        var fields = ["session": session]
        fields["secretProof"] = try await prove?("browser.credentials", fields)
        return try await client.call("browser.credentials", params: fields)
    }

    public func fillCredential(session: String, itemId: String, field: String) async throws -> BrowserCredentialFillResponse {
        var fields = ["session": session, "itemId": itemId, "field": field]
        fields["secretProof"] = try await prove?("browser.credential.fill", fields)
        return try await client.call("browser.credential.fill", params: fields)
    }
}
