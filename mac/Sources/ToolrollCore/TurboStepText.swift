import Foundation
import ToolrollShared

public struct TurboStepText {
    public let preview: String
    public let full: String
    public let reason: String
    public let canAllow: Bool

    public init(_ request: TurboRequest) {
        let input = TurboInput(request)
        preview = input?.step ?? (request.hidden ? request.title : "Requested a tool")
        full = input?.full ?? preview
        reason = input != nil || request.hidden ? request.reason : "Toolroll can’t show the full input."
        canAllow = input != nil
    }
}
