import Foundation
import Security
import Sparkle
import ToolrollCore

@MainActor
final class SparkleDriver: NSObject, UpdateDriver, SPUUserDriver, SPUUpdaterDelegate {
    private weak var model: AutoUpdater?
    private lazy var updater = SPUUpdater(hostBundle: .main, applicationBundle: .main, userDriver: self, delegate: self)
    private var expected: Double = 0
    private var received: Double = 0

    init(model: AutoUpdater? = nil) {
        self.model = model
        super.init()
    }

    static func forThisCopy(_ bundle: Bundle = .main) -> SparkleDriver? {
        let info = bundle.infoDictionary ?? [:]
        guard info["ToolrollRelease"] as? Bool == true,
              let key = info["SUPublicEDKey"] as? String, Data(base64Encoded: key)?.count == 32,
              info["SUFeedURL"] as? String == AutoUpdater.feed,
              info["SURequireSignedFeed"] as? Bool == true, info["SUVerifyUpdateBeforeExtraction"] as? Bool == true,
              info["SUAllowsKeyRotationBeforeExtraction"] as? Bool == false, info["SUAllowsAutomaticUpdates"] as? Bool == false
        else { return nil }
        var code: SecStaticCode?
        var requirement: SecRequirement?
        let flags = SecCSFlags()
        let developerID = "anchor apple generic and identifier \"com.toolroll.mac\" and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
        guard SecStaticCodeCreateWithPath(bundle.bundleURL as CFURL, flags, &code) == errSecSuccess, let code,
              SecRequirementCreateWithString(developerID as CFString, flags, &requirement) == errSecSuccess, let requirement,
              SecStaticCodeCheckValidity(code, flags, requirement) == errSecSuccess else { return nil }
        return SparkleDriver()
    }

    var automatic: Bool {
        get { updater.automaticallyChecksForUpdates }
        set { updater.automaticallyChecksForUpdates = newValue }
    }

    func start(_ model: AutoUpdater) throws {
        self.model = model
        try updater.start()
    }

    func check() { updater.checkForUpdates() }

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
        let valid = appcastItem.signingValidationStatus == .succeeded && !appcastItem.isInformationOnlyUpdate
            && appcastItem.displayVersionString == appcastItem.versionString
        let offered = model.offer(appcastItem.versionString, url: appcastItem.fileURL?.absoluteString,
                                  signed: valid, text: appcastItem.itemDescription, dismiss: { reply(.dismiss) }) { reply(.install) }
        if !offered { reply(.dismiss) }
        else if state.stage == .installing {
            model.resumeInstallation { reply(.install) }
        }
    }

    func showUpdateReleaseNotes(with downloadData: SPUDownloadData) {}
    func showUpdateReleaseNotesFailedToDownloadWithError(_ error: Error) {}

    func showUpdateNotFoundWithError(_ error: Error, acknowledgement: @escaping () -> Void) {
        let reason = (error as NSError).userInfo[SPUNoUpdateFoundReasonKey] as? NSNumber
        model?.noUpdate(newerSystem: reason?.int32Value == SPUNoUpdateFoundReason.systemIsTooOld.rawValue)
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
    func dismissUpdateInstallation() { model?.interrupted() }
}
