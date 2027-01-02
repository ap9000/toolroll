import Foundation
@_exported import ToolrollShared
@_exported import ToolrollCompanionTransport
@_exported import ToolrollCompanionChat

public typealias CompanionOpenEnum = OpenWireEnum
public typealias CanvasPin = CanvasRemotePin

extension DeviceHello {
    public var servesChat: Bool { features?.contains(ChatLimits.feature) == true }
}

public enum WorkView: String, CaseIterable, Sendable, Hashable {
    case needsYou = "needs-you"
    case all = "all"
    case running = "running"
    case queued = "queued"
    case completed = "completed"
    case archived
}
