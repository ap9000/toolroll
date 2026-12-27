import Foundation
@_exported import ToolrollShared

public typealias CompanionOpenEnum = OpenWireEnum
public typealias CanvasPin = CanvasRemotePin

public struct CompanionRPCEnvelope<R: Decodable>: Decodable {
    public let ok: Bool
    public let result: R
}

public struct DeviceHello: Codable, Equatable, Sendable {
    public let version: Int?
    public let workspaceId: String
    public let workspaceLabel: String?
    public let account: String?
    public let deviceId: String
    public let paths: [CompanionPath]?
    public let consoleUrl: String?
    public let features: [String]?

    private enum CodingKeys: String, CodingKey {
        case version, workspaceId, workspaceLabel, account, deviceId, paths, consoleUrl, features
    }

    public init(
        version: Int? = 1, workspaceId: String, workspaceLabel: String? = nil, account: String? = nil,
        deviceId: String, paths: [CompanionPath]? = nil, consoleUrl: String? = nil, features: [String]? = nil
    ) {
        self.version = version
        self.workspaceId = workspaceId
        self.workspaceLabel = workspaceLabel
        self.account = account
        self.deviceId = deviceId
        self.paths = paths
        self.consoleUrl = consoleUrl
        self.features = features
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = try c.decodeIfPresent(Int.self, forKey: .version)
        workspaceId = try c.decode(String.self, forKey: .workspaceId)
        workspaceLabel = try c.decodeIfPresent(String.self, forKey: .workspaceLabel)
        account = try c.decodeIfPresent(String.self, forKey: .account)
        deviceId = try c.decode(String.self, forKey: .deviceId)
        paths = (try? c.decodeIfPresent([CompanionPath].self, forKey: .paths)) ?? nil
        consoleUrl = (try? c.decodeIfPresent(String.self, forKey: .consoleUrl)) ?? nil
        features = ((try? c.decodeIfPresent([String].self, forKey: .features)) ?? nil).map { Array($0.prefix(256)) }
    }

    public var servesChat: Bool { features?.contains(ChatLimits.feature) == true }

    public var validPaths: [CompanionPath]? {
        guard let paths, (try? CompanionPathRules.validate(paths)) != nil else { return nil }
        return paths
    }
}

public enum WorkView: String, CaseIterable, Sendable, Hashable {
    case needsYou = "needs-you"
    case all = "all"
    case running = "running"
    case queued = "queued"
    case completed = "completed"
    case archived
}
