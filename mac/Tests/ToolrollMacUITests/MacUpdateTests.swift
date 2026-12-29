import AppKit
import Foundation
import Sparkle
import SwiftUI
import Testing
import ToolrollCore
import struct ToolrollShared.AppearancePreference
@testable import ToolrollApp

@MainActor
private final class TestDriver: UpdateDriver {
    var automatic = true
    var checks = 0
    var downloads = 0
    var restarts = 0
    weak var model: AutoUpdater?
    func start(_ model: AutoUpdater) { self.model = model }
    func check() { checks += 1 }

    @discardableResult
    func offer(_ version: String = "1.3.0", signed: Bool = true, url: String? = nil) -> Bool {
        let path = AutoUpdater.releases + "/download/v\(version)/Toolroll-\(version)-macos.dmg"
        return model?.offer(version, url: url ?? path, signed: signed,
                            text: "Compare saved versions of a Page.\nSee what changed before you approve a release.") {
            self.downloads += 1
        } == true
    }
}

@MainActor
private final class TestSession: UpdateSession {
    var sessionInProgress = false
    var canCheckForUpdates = true
    var checks = 0
    func checkForUpdates() { checks += 1 }
}

@MainActor
struct MacUpdateTests {
    private func started() -> (AutoUpdater, TestDriver) {
        let model = AutoUpdater(installed: "1.2.0")
        let driver = TestDriver()
        model.start(driver)
        return (model, driver)
    }

    @Test func aCopyThatCannotVerifyUpdatesHasNoUpdater() async throws {
        let model = AutoUpdater(installed: "1.2.0")
        model.start(nil)
        model.check()
        model.setAutomatic(true)
        #expect(model.phase == .off && !model.automatic && !model.hasUpdate)

        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let release: [String: Any] = [
            "CFBundleIdentifier": "com.toolroll.mac", "ToolrollRelease": true,
            "SUPublicEDKey": Data(repeating: 1, count: 32).base64EncodedString(), "SUFeedURL": AutoUpdater.feed,
            "SURequireSignedFeed": true, "SUVerifyUpdateBeforeExtraction": true,
            "SUAllowsKeyRotationBeforeExtraction": false, "SUAllowsAutomaticUpdates": false,
        ]
        for (index, info) in [["CFBundleIdentifier": "com.toolroll.mac"], release].enumerated() {
            let contents = folder.appending(path: "\(index).app/Contents")
            try FileManager.default.createDirectory(at: contents, withIntermediateDirectories: true)
            try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
                .write(to: contents.appending(path: "Info.plist"))
            let bundle = try #require(Bundle(url: contents.deletingLastPathComponent()))
            #expect(bundle.bundleIdentifier == "com.toolroll.mac")
            let driver = await SparkleDriver.forThisCopy(bundle)
            #expect(driver == nil)
        }
    }

    @Test func checksOnceAndRefusesUnverifiedOrOlderUpdates() {
        let (model, driver) = started()
        #expect(model.phase == .idle && model.automatic)
        model.setAutomatic(false)
        #expect(!driver.automatic && !model.automatic)
        model.check()
        model.check()
        #expect(driver.checks == 1 && model.phase == .checking)
        model.noUpdate()
        #expect(model.phase == .current)
        #expect(!driver.offer(signed: false))
        for version in ["1.1.99", "1.2.0", "1.2.1-beta"] { #expect(!driver.offer(version)) }
        #expect(!driver.offer(url: "http://example.org/other.dmg"))
        let zeros = AutoUpdater(installed: "1.02.0")
        zeros.start(driver)
        #expect(!driver.offer("1.2.0"))
        driver.model = model
        model.download()
        #expect(driver.downloads == 0)
        driver.offer()
        model.download()
        model.fail("Invalid archive signature")
        #expect(!model.ready { driver.restarts += 1 })
        model.restart()
        #expect(model.phase == .failed("Invalid archive signature") && driver.restarts == 0)
    }

    @Test func eachStepWaitsForAPerson() {
        let (model, driver) = started()
        #expect(driver.offer("1.10.0"))
        #expect(model.phase == .available && model.notes.count == 2 && driver.downloads == 0)
        model.restart()
        model.download()
        model.download()
        #expect(driver.downloads == 1 && model.phase == .downloading(nil))
        model.progress(0.7)
        model.progress(0.5, preparing: true)
        #expect(model.phase == .preparing(0.5))
        #expect(model.ready { driver.restarts += 1 })
        #expect(model.phase == .ready && driver.restarts == 0)
        model.restart()
        #expect(model.phase == .restarting && driver.restarts == 1)
        model.retryTermination { driver.restarts += 1 }
        #expect(model.phase == .ready && driver.restarts == 1)
        model.restart()
        #expect(driver.restarts == 2)
    }

    @Test(arguments: [true, false]) func resumesAfterACancelledQuit(cancelledFirst: Bool) {
        for staged in [true, false] {
            let (model, driver) = started()
            let callbacks = SparkleDriver(model: model)
            driver.offer()
            if staged {
                model.resumeInstallation { driver.restarts += 1 }
                model.restart()
                #expect(driver.restarts == 1)
            } else {
                model.download()
            }
            var installs = 0
            callbacks.showReady { choice in
                #expect(choice == .install)
                installs += 1
            }
            #expect(model.phase == .ready && installs == 0)
            model.restart()
            #expect(installs == 1)
            if cancelledFirst { model.cancelledQuit() }
            var retries = 0
            callbacks.showInstallingUpdate(withApplicationTerminated: false) { retries += 1 }
            if !cancelledFirst { model.cancelledQuit() }
            #expect(model.phase == .ready && retries == 0)
            model.restart()
            #expect(retries == 1 && installs == 1)
            callbacks.dismissUpdateInstallation()
            model.restart()
            #expect(retries == 1)
        }
    }

    @Test func unexpectedCallbacksLeaveACheckOrRestart() {
        let error = CocoaError(.fileReadCorruptFile)
        let events: [(SparkleDriver) -> Void] = [
            { $0.showUserInitiatedUpdateCheck {} },
            { $0.showDownloadInitiated {} },
            { $0.showDownloadDidReceiveExpectedContentLength(40) },
            { $0.showDownloadDidReceiveData(ofLength: 5) },
            { $0.showDownloadDidStartExtractingUpdate() },
            { $0.showExtractionReceivedProgress(0.3) },
            { $0.showReady { choice in #expect(choice == .dismiss) } },
            { $0.showInstallingUpdate(withApplicationTerminated: false) { Issue.record("Unexpected retry") } },
            { $0.showInstallingUpdate(withApplicationTerminated: true) { Issue.record("Already terminated") } },
            { $0.showUpdateInstalledAndRelaunched(true) {} },
            { $0.showUpdateNotFoundWithError(error) {} },
            { $0.showUpdaterError(error) {} },
            { $0.showUpdateInFocus() },
            { $0.dismissUpdateInstallation() },
        ]
        for event in events {
            let (model, driver) = started()
            driver.offer()
            event(SparkleDriver(model: model))
            guard case .failed = model.phase else { Issue.record("No recovery action"); continue }
            model.download()
            model.restart()
            #expect(driver.downloads == 0 && driver.restarts == 0)
            model.check()
            #expect(driver.checks == 1 && model.phase == .checking)
        }
        let (model, driver) = started()
        let callbacks = SparkleDriver(model: model)
        driver.offer()
        model.download()
        callbacks.showDownloadInitiated { Issue.record("Valid download interrupted") }
        callbacks.showDownloadDidReceiveExpectedContentLength(20)
        callbacks.showDownloadDidReceiveData(ofLength: 10)
        #expect(model.phase == .downloading(0.5))
        callbacks.showDownloadDidStartExtractingUpdate()
        callbacks.showExtractionReceivedProgress(0.25)
        #expect(model.phase == .preparing(0.25))
    }

    @Test func namesTheActualFailure() {
        func sparkle(_ code: SUError, _ info: [String: Any] = [:]) -> NSError {
            NSError(domain: SUSparkleErrorDomain, code: Int(code.rawValue), userInfo: info)
        }
        let (model, driver) = started()
        let callbacks = SparkleDriver(model: model)
        func failure(_ error: NSError) -> String? {
            callbacks.showUpdaterError(error) {}
            guard case .failed(let words) = model.phase else { return nil }
            return words
        }
        model.check()
        #expect(failure(sparkle(.downloadError)) == "Couldn’t check for updates.")
        model.check()
        #expect(failure(sparkle(.runningTranslocated))?.contains("Applications") == true)
        driver.offer()
        model.download()
        #expect(failure(sparkle(.downloadError)) == "Couldn’t download the update.")
        driver.offer()
        model.download()
        model.progress(1, preparing: true)
        #expect(failure(sparkle(.signatureError)) == "Couldn’t verify the update. Nothing was installed.")
        let unchecked = AutoUpdater.Phase.failed("Couldn’t check for updates.")
        let outcomes: [(SPUNoUpdateFoundReason?, Bool, AutoUpdater.Phase)] = [
            (.onLatestVersion, true, .current), (.onNewerThanLatestVersion, true, .current),
            (.onLatestVersion, false, unchecked), (.unknown, true, unchecked), (nil, false, unchecked),
            (.hardwareDoesNotSupportARM64, true, unchecked),
            (.systemIsTooOld, true, .failed("The latest version needs a newer macOS.")),
            (.systemIsTooNew, true, .failed("The latest version doesn’t support this macOS yet.")),
        ]
        for (reason, listed, expected) in outcomes {
            var info: [String: Any] = [:]
            if let reason { info[SPUNoUpdateFoundReasonKey] = NSNumber(value: reason.rawValue) }
            if listed { info[SPULatestAppcastItemFoundKey] = "a release" }
            model.check()
            callbacks.showUpdateNotFoundWithError(sparkle(.noUpdateError, info)) {}
            #expect(model.phase == expected)
        }
    }

    @Test func aCheckDuringAnAutomaticOneWaitsForItsTurn() {
        for found in [true, false] {
            let model = AutoUpdater(installed: "1.2.0")
            let start = TestDriver()
            model.start(start)
            let session = TestSession()
            let callbacks = SparkleDriver(model: model, session: session)
            session.sessionInProgress = true
            session.canCheckForUpdates = false
            model.check()
            callbacks.check()
            #expect(session.checks == 0 && model.phase == .checking)
            if found {
                #expect(start.offer())
            } else {
                callbacks.dismissUpdateInstallation()
                #expect(model.phase == .checking)
            }
            session.sessionInProgress = false
            session.canCheckForUpdates = true
            callbacks.finishedCycle()
            callbacks.finishedCycle()
            #expect(session.checks == (found ? 0 : 1))
            if found { #expect(model.phase == .available); continue }
            callbacks.showUpdaterError(CocoaError(.fileReadCorruptFile)) {}
            #expect(model.phase == .failed("Couldn’t check for updates."))
        }
    }

    @Test func aCheckWaitsWhileTheNextAutomaticOneIsPlanned() {
        let model = AutoUpdater(installed: "1.2.0")
        model.start(TestDriver())
        let session = TestSession()
        let callbacks = SparkleDriver(model: model, session: session)
        let updater = SPUUpdater(hostBundle: .main, applicationBundle: .main, userDriver: callbacks, delegate: callbacks)
        session.sessionInProgress = true
        session.canCheckForUpdates = false
        model.check()
        callbacks.check()
        callbacks.updater(updater, willScheduleUpdateCheckAfterDelay: 60)
        #expect(session.checks == 0)
        session.sessionInProgress = false
        session.canCheckForUpdates = true
        callbacks.updater(updater, willScheduleUpdateCheckAfterDelay: 60)
        #expect(session.checks == 1 && model.phase == .checking)
    }

    @Test func theOpenCardSurvivesARefusedUpdate() {
        let (model, driver) = started()
        driver.offer()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: 300), styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = NSHostingView(rootView: AboutUpdateView(updates: model).workspaceTheme())
        window.alphaValue = 0
        window.orderBack(nil)
        defer { window.orderOut(nil) }
        func draw() {
            window.contentView?.layoutSubtreeIfNeeded()
            window.displayIfNeeded()
            RunLoop.main.run(until: Date())
        }
        draw()
        #expect(!model.notes.isEmpty)
        model.fail()
        draw()
        #expect(model.notes.isEmpty)
    }

    @Test func aFailedAutomaticCheckStaysQuiet() {
        let (model, driver) = started()
        let callbacks = SparkleDriver(model: model)
        func fail() {
            callbacks.showUpdaterError(CocoaError(.fileReadCorruptFile)) {}
            callbacks.showUpdateNotFoundWithError(CocoaError(.fileReadCorruptFile)) {}
            driver.offer(signed: false)
            callbacks.dismissUpdateInstallation()
        }
        fail()
        #expect(model.phase == .idle)
        model.check()
        model.noUpdate()
        fail()
        #expect(model.phase == .current)
        model.check()
        model.fail()
        fail()
        #expect(model.phase == .failed("Couldn’t check for updates."))
    }

    @Test func saysWhenTheConnectedToolrollIsNewer() {
        let model = AutoUpdater(installed: "0.9.206")
        for version in [nil, "0.9.206", "0.9.99", "0.9.0230", "development"] {
            model.connected(to: version)
            #expect(model.mismatch == nil)
        }
        model.connected(to: "0.9.229")
        #expect(model.newerService == "0.9.229")
        #expect(model.mismatch?.contains("Build and install the app again") == true && !model.hasUpdate)
        let driver = TestDriver()
        model.start(driver)
        #expect(model.mismatch?.contains("(0.9.229).") == true && model.mismatch?.contains("Build") == false)
        model.connected(to: "0.9.206")
        #expect(model.mismatch == nil)
    }

    @Test func aFailedStartLeavesNothingBehind() {
        let model = AutoUpdater(installed: "1.2.0")
        weak var driver: SparkleDriver?
        autoreleasepool {
            let started = SparkleDriver()
            driver = started
            #expect(throws: (any Error).self) { try started.start(model) }
        }
        #expect(driver == nil && model.phase == .off)
    }

    @Test func drawsTheCard() throws {
        guard let out = ProcessInfo.processInfo.environment["TOOLROLL_UPDATE_OUT"] else { return }
        try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
        let appearance = WorkspaceThemeEngine.shared.appearance
        let original = appearance.value
        defer { appearance.preview(original) }
        let size = CGSize(width: 560, height: 300)
        for (mode, name) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] {
            appearance.preview(AppearancePreference(theme: "system", scheme: mode))
            for state in ["off", "current", "available", "downloading", "ready", "failed"] {
                let model = AutoUpdater(installed: "0.9.230")
                let driver = TestDriver()
                if state != "off" { model.start(driver) }
                switch state {
                case "current": model.check(); model.noUpdate()
                case "available", "downloading", "ready":
                    driver.offer("0.9.231")
                    if state != "available" { model.download(); model.progress(0.45) }
                    if state == "ready" { _ = model.ready {} }
                case "failed": model.check(); model.fail()
                default: break
                }
                let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
                window.appearance = NSAppearance(named: name)
                let host = NSHostingView(rootView: AboutUpdateView(updates: model).workspaceBackground().workspaceTheme()
                    .frame(width: size.width, height: size.height))
                host.sizingOptions = []
                window.contentView = host
                window.alphaValue = 0
                window.ignoresMouseEvents = true
                window.orderBack(nil)
                defer { window.orderOut(nil) }
                host.layoutSubtreeIfNeeded()
                window.displayIfNeeded()
                let bitmap = try #require(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.effectiveAppearance.performAsCurrentDrawingAppearance { host.cacheDisplay(in: host.bounds, to: bitmap) }
                try #require(bitmap.representation(using: .png, properties: [:]))
                    .write(to: URL(filePath: out).appending(path: "\(state)-\(mode).png"))
            }
        }
    }
}
