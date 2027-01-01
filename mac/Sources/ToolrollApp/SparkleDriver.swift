import Foundation
import Security
import Sparkle
import ToolrollCore

@MainActor
protocol UpdateSession: AnyObject {
    var sessionInProgress: Bool { get }
    var canCheckForUpdates: Bool { get }
    func checkForUpdates()
}

extension SPUUpdater: UpdateSession {}

@MainActor
final class SparkleDriver: NSObject, UpdateDriver, SPUUserDriver, SPUUpdaterDelegate {
    private weak var model: AutoUpdater?
    private var updater: SPUUpdater?
    private var session: UpdateSession?
    private var waiting = false
    private var expected: Double = 0
    private var received: Double = 0

    init(model: AutoUpdater? = nil, session: UpdateSession? = nil) {
        self.model = model
        self.session = session
        super.init()
    }

    static func hasReleaseMetadata(_ bundle: Bundle = .main) -> Bool {
        let info = bundle.infoDictionary ?? [:]
        guard info["ToolrollRelease"] as? Bool == true,
              let key = info["SUPublicEDKey"] as? String, Data(base64Encoded: key)?.count == 32,
              info["SUFeedURL"] as? String == AutoUpdater.feed,
              info["SURequireSignedFeed"] as? Bool == true, info["SUVerifyUpdateBeforeExtraction"] as? Bool == true,
              info["SUAllowsKeyRotationBeforeExtraction"] as? Bool == false, info["SUAllowsAutomaticUpdates"] as? Bool == false
        else { return false }
        return true
    }

    nonisolated static func verifyCodeSignature(at bundleURL: URL) -> Bool {
        var code: SecStaticCode?
        var requirement: SecRequirement?
        let flags = SecCSFlags()
        #if UPDATE_TRIAL
        let developerID = "anchor apple generic and identifier \"com.toolroll.mac.trial\""
        #else
        let developerID = "anchor apple generic and identifier \"com.toolroll.mac\" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
        #endif
        guard SecStaticCodeCreateWithPath(bundleURL as CFURL, flags, &code) == errSecSuccess, let code,
              SecRequirementCreateWithString(developerID as CFString, flags, &requirement) == errSecSuccess, let requirement,
              SecStaticCodeCheckValidity(code, flags, requirement) == errSecSuccess else { return false }
        return true
    }

    static func forThisCopy(_ bundle: Bundle = .main) async -> SparkleDriver? {
        guard hasReleaseMetadata(bundle) else { return nil }
        let url = bundle.bundleURL
        let valid = await Task.detached(priority: .utility) {
            Self.verifyCodeSignature(at: url)
        }.value
        return valid ? SparkleDriver() : nil
    }

    var automatic: Bool {
        get { updater?.automaticallyChecksForUpdates ?? false }
        set { updater?.automaticallyChecksForUpdates = newValue }
    }

    func start(_ model: AutoUpdater) throws {
        self.model = model
        let updater = SPUUpdater(hostBundle: .main, applicationBundle: .main, userDriver: self, delegate: self)
        try updater.start()
        self.updater = updater
        session = updater
    }

    func check() {
        guard let session else { return }
        waiting = session.sessionInProgress && !session.canCheckForUpdates
        if !waiting { session.checkForUpdates() }
    }

    func finishedCycle() {
        guard waiting else { return }
        waiting = false
        if model?.phase == .checking { check() }
    }

    func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: (any Error)?) {
        finishedCycle()
    }

    func updater(_ updater: SPUUpdater, willScheduleUpdateCheckAfterDelay delay: TimeInterval) {
        finishedCycle()
    }

    func feedURLString(for updater: SPUUpdater) -> String? { AutoUpdater.feed }

    func show(_ request: SPUUpdatePermissionRequest, reply: @escaping (SUUpdatePermissionResponse) -> Void) {
        reply(SUUpdatePermissionResponse(automaticUpdateChecks: false, sendSystemProfile: false))
    }

    func showUserInitiatedUpdateCheck(cancellation: @escaping () -> Void) {
        guard let model else { cancellation(); return }
        model.beganTransfer(checking: true, cancel: cancellation)
    }

    func showUpdateFound(with appcastItem: SUAppcastItem, state: SPUUserUpdateState, reply: @escaping (SPUUserUpdateChoice) -> Void) {
        guard let model else { reply(.dismiss); return }
        waiting = false
        let valid = appcastItem.signingValidationStatus == .succeeded && !appcastItem.isInformationOnlyUpdate
            && appcastItem.displayVersionString == appcastItem.versionString
        let offered = model.offer(appcastItem.versionString, url: appcastItem.fileURL?.absoluteString,
                                  signed: valid, text: appcastItem.itemDescription, dismiss: { reply(.dismiss) }) { reply(.install) }
        if !offered { reply(.dismiss) }
        else if state.stage == .installing {
            model.resumeInstallation { reply(.install) }
        } else if !state.userInitiated && automatic && UserDefaults.standard.bool(forKey: "downloadSignedUpdates") {
            // Use the same verified offer as Download. showReady still waits for Restart.
            model.download()
        }
    }

    func showUpdateReleaseNotes(with downloadData: SPUDownloadData) {}
    func showUpdateReleaseNotesFailedToDownloadWithError(_ error: Error) {}

    func showUpdateNotFoundWithError(_ error: Error, acknowledgement: @escaping () -> Void) {
        let info = (error as NSError).userInfo
        let reason = (info[SPUNoUpdateFoundReasonKey] as? NSNumber).flatMap { SPUNoUpdateFoundReason(rawValue: $0.int32Value) }
        let problem: String? = switch reason {
        case .onLatestVersion where info[SPULatestAppcastItemFoundKey] != nil, .onNewerThanLatestVersion: nil
        case .systemIsTooOld: "The latest version needs a newer macOS."
        case .systemIsTooNew: "The latest version doesn’t support this macOS yet."
        default: AutoUpdater.unchecked
        }
        model?.noUpdate(problem: problem)
        acknowledgement()
    }

    func showUpdaterError(_ error: Error, acknowledgement: @escaping () -> Void) {
        let error = error as NSError
        let misplaced = error.domain == SUSparkleErrorDomain
            && [SUError.runningFromDiskImageError.rawValue, SUError.runningTranslocated.rawValue].contains(OSStatus(error.code))
        model?.fail(misplaced ? "Move Toolroll to Applications and open it there to update." : nil)
        acknowledgement()
    }

    func showDownloadInitiated(cancellation: @escaping () -> Void) {
        guard let model else { cancellation(); return }
        model.beganTransfer(checking: false, cancel: cancellation)
        received = 0
        expected = 0
    }
    func showDownloadDidReceiveExpectedContentLength(_ length: UInt64) {
        if model?.receivingDownload() == true { expected = Double(length) }
    }
    func showDownloadDidReceiveData(ofLength length: UInt64) {
        guard model?.receivingDownload() == true else { return }
        received += Double(length)
        model?.progress(expected > 0 ? min(1, received / expected) : nil)
    }
    func showDownloadDidStartExtractingUpdate() { model?.progress(nil, preparing: true) }
    func showExtractionReceivedProgress(_ progress: Double) { model?.progress(progress, preparing: true) }
    func showReady(toInstallAndRelaunch reply: @escaping (SPUUserUpdateChoice) -> Void) {
        if model?.ready({ reply(.install) }) != true { reply(.dismiss) }
    }
    func showInstallingUpdate(withApplicationTerminated terminated: Bool, retryTerminatingApplication retry: @escaping () -> Void) {
        if terminated { model?.interrupted() }
        else { model?.retryTermination(retry) }
    }
    func showUpdateInstalledAndRelaunched(_ relaunched: Bool, acknowledgement: @escaping () -> Void) {
        model?.interrupted()
        acknowledgement()
    }
    func showUpdateInFocus() { model?.unexpected() }
    func dismissUpdateInstallation() { if !waiting { model?.interrupted() } }
}
