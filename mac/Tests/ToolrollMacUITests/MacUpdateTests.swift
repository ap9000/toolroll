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
struct MacUpdateTests {
    private func started() -> (AutoUpdater, TestDriver) {
        let model = AutoUpdater(installed: "1.2.0")
        let driver = TestDriver()
        model.start(driver)
        return (model, driver)
    }

    @Test func aCopyThatCannotVerifyUpdatesHasNoUpdater() throws {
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
            #expect(SparkleDriver.forThisCopy(bundle) == nil)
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
        model.check()
        callbacks.showUpdateNotFoundWithError(sparkle(.noUpdateError, [
            SPUNoUpdateFoundReasonKey: NSNumber(value: SPUNoUpdateFoundReason.systemIsTooOld.rawValue),
        ])) {}
        #expect(model.phase == .failed("The latest version needs a newer macOS."))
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
