import LocalAuthentication
import SwiftUI
import ToolrollCompanionCore

/// The one next step a task screen offers.
enum NextStep: Equatable {
    case approvePlan
    case answerQuestion
    case reviewChanges
    case watchLive(run: Int)
    case viewChanges
    case unblockTask
    case none

    init(row: WorkRow?, steps: StepCards?, diff: ResultDiff?, supportsWorkV2: Bool = true, stepsCurrent: Bool = true) {
        if steps?.movedToRoadmap != nil || row?.movedToRoadmap != nil {
            self = .none
            return
        }
        let kind = row?.kind
        let hasFiles = !(diff?.files.isEmpty ?? true)
        if steps?.question != nil || steps?.agentQuestion.map({ $0.closed == nil }) == true {
            self = .answerQuestion
        } else if kind == .decide, row?.need?.ask == .answer, let steps, steps.taskReplies != true, steps.agentQuestion == nil,
                  steps.liveRun != nil || !supportsWorkV2 {
            self = .answerQuestion
        } else if let ask = steps?.resultAsk, ask.act != "task" {
            self = .reviewChanges
        } else if let run = steps?.liveRun {
            self = .watchLive(run: run)
        } else if steps?.recovery != nil || steps?.phoneHold != nil || steps?.retry != nil {
            self = .unblockTask
        } else if steps?.planQueued == true {
            self = .none
        } else if steps?.waitingTerms != nil || steps?.cards?.contains(where: { $0.key == .approve && $0.needsYou }) == true {
            self = .approvePlan
        } else if steps?.review != nil || steps?.cards?.contains(where: { $0.key == .ready && $0.needsYou }) == true {
            self = .reviewChanges
        } else if steps?.stopped != nil || steps?.planStopped != nil || steps?.failure != nil {
            self = .unblockTask
        } else if kind == .decide, row?.need?.ask == .answer {
            self = steps?.agentQuestion == nil && steps?.waiting == nil ? .answerQuestion : .none
        } else if kind == .decide, row?.need?.ask.map({ [.approve, .release].contains($0) }) ?? true,
                  !(stepsCurrent && steps?.planApproved == true) {
            self = .approvePlan
        } else if kind == .review {
            self = .reviewChanges
        } else if kind == .unblock || kind == .failed {
            self = .unblockTask
        } else if hasFiles {
            self = .viewChanges
        } else {
            self = .none
        }
    }

    /// The state word when the task's Work row isn't loaded (opened from a link).
    var fallbackStatus: (word: String, tone: WorkTone)? {
        switch self {
        case .approvePlan, .answerQuestion: return ("Decide", .needs)
        case .reviewChanges: return ("Review", .needs)
        case .watchLive: return ("Running", .live)
        case .viewChanges: return ("Done", .done)
        case .unblockTask: return ("Unblock", .needs)
        case .none: return nil
        }
    }

    /// The ask in plain words: what the header leads with.
    var headline: String {
        switch self {
        case .approvePlan: return "Waiting for your approval"
        case .answerQuestion: return "Waiting for your answer"
        case .reviewChanges: return "Waiting for your review"
        case .watchLive: return "An agent is working on it"
        case .viewChanges: return "Done"
        case .unblockTask: return "This task is stuck"
        case .none: return "Nothing needs you"
        }
    }
}

/// Why an approval always asks for a live passkey (never the unlocked window), from what the phone can see. Display
/// only: the Mac decides again on every act (ADR 0005).
enum AlwaysAsksReason: Equatable {
    case protectedWork
    case release
    case exception

    var caption: String {
        switch self {
        case .protectedWork: return "Always asks for your passkey · protected work"
        case .release: return "Always asks for your passkey · release"
        case .exception: return "Always asks for your passkey · exception"
        }
    }
}

extension StepCards {
    var approveAlwaysAsks: AlwaysAsksReason? {
        if passkey?.release == true { return .release }
        if passkey?.protectedWork == true { return .protectedWork }
        return nil
    }

    var acceptAlwaysAsks: AlwaysAsksReason? {
        if review?.accept?.owed == "exception" { return .exception }
        if passkey?.protectedWork == true { return .protectedWork }
        return nil
    }
}

/// What confirms it's you, named for this iPhone ("Face ID", "Touch ID", or the passcode).
enum DeviceUnlockName {
    static var current: String {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil)
        switch context.biometryType {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        case .opticID: return "Optic ID"
        default: return "Your passcode"
        }
    }
}

/// User-facing words for a failed load (the copy lives in Core, where every code is tested).
func loadFailureMessage(_ error: Error) -> String {
    if error is OfflineError { return "Can't reach your Mac." }
    return CompanionCopy.loadFailure(error)
}

typealias OfflineError = PictureReads.Offline
