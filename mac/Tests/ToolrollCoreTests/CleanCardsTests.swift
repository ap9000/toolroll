import Foundation
import Testing
@testable import ToolrollCore

@Suite("Clean cards, approval security & app screen baselines")
struct CleanCardsTests {
    private static let minimalPNG = Data([
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
        0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xDE,
    ])

    private static let alternatePNG = Data([
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
        0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
        0x08, 0x02, 0x00, 0x00, 0x00, 0xFD, 0xD4, 0x9A, 0x73,
    ])

    @Test("ApprovalSecuritySettings defaults to low-friction false and round-trips cleanly")
    func approvalSecurityDefaultsAndRoundTrip() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-approval-sec-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        #expect(ApprovalSecuritySettings.default.requireConfirmation == false)

        let defaultURL = ApprovalSecuritySettingsStore.defaultURL(home: tmpDir)
        #expect(defaultURL.path.hasSuffix(".config/toolroll/approval-security.json"))

        let missingLoaded = ApprovalSecuritySettingsStore.load(from: defaultURL)
        #expect(missingLoaded.requireConfirmation == false)

        ApprovalSecuritySettingsStore.save(ApprovalSecuritySettings(requireConfirmation: true), to: defaultURL)
        let enabledLoaded = ApprovalSecuritySettingsStore.load(from: defaultURL)
        #expect(enabledLoaded.requireConfirmation == true)

        ApprovalSecuritySettingsStore.save(ApprovalSecuritySettings(requireConfirmation: false), to: defaultURL)
        let disabledLoaded = ApprovalSecuritySettingsStore.load(from: defaultURL)
        #expect(disabledLoaded.requireConfirmation == false)

        try Data("not valid json".utf8).write(to: defaultURL)
        let corruptLoaded = ApprovalSecuritySettingsStore.load(from: defaultURL)
        #expect(corruptLoaded.requireConfirmation == false)
    }

    @Test("AppSurfaceStorage preserves separate Before baseline checkpoints across recaptures")
    func appSurfaceSeparateBaselineCheckpoints() throws {
        let tmpRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-app-baseline-\(UUID().uuidString)", isDirectory: true)
        let home = tmpRoot.appendingPathComponent("home", isDirectory: true)
        let repo = tmpRoot.appendingPathComponent("repo", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: repo, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpRoot) }

        let surface = AppSurface(
            id: "ios",
            kind: "ios",
            label: "iOS",
            build: AppSurfaceBuild(project: "ios/App.xcodeproj", scheme: "App", bundleId: "dev.toolroll.app"),
            device: "iPhone 16",
            paths: ["ios"],
            appearances: ["light", "dark"],
            screens: [AppScreen(id: "inbox", title: "Inbox", launch: [], view: "ios/InboxView.swift")]
        )

        let surfaceDir = AppSurfaceStorage.surfaceCacheDir(projectRoot: repo.path, surface: "ios", home: home)
        let captureA = surfaceDir.appendingPathComponent("s-aaa111", isDirectory: true)
        let captureB = surfaceDir.appendingPathComponent("s-bbb222", isDirectory: true)
        try FileManager.default.createDirectory(at: captureA, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: captureB, withIntermediateDirectories: true)

        try Self.minimalPNG.write(to: captureA.appendingPathComponent("inbox-light.png"))
        try Self.minimalPNG.write(to: captureA.appendingPathComponent("inbox-dark.png"))
        let indexA = AppCaptureIndex(
            schema: AppCaptureIndex.schemaName,
            surface: "ios",
            device: "iPhone 16",
            os: "18.0",
            stateKey: "s-aaa111",
            commit: "aaa111",
            capturedAt: "2026-01-01T00:00:00Z",
            captures: [
                AppCaptureEntry(screen: "inbox", appearance: "light", file: "inbox-light.png", commit: "aaa111", capturedAt: "2026-01-01T00:00:00Z"),
                AppCaptureEntry(screen: "inbox", appearance: "dark", file: "inbox-dark.png", commit: "aaa111", capturedAt: "2026-01-01T00:00:00Z"),
            ]
        )
        let setA = AppCaptureSet(index: indexA, folder: captureA.path, isStale: false)

        let firstBoards = AppSurfaceStorage.layoutAppArtboards(
            surface: surface,
            captures: setA,
            originY: 0,
            projectRoot: repo.path,
            home: home
        )
        let firstLight = try #require(firstBoards.first(where: { $0.appearance == "light" }))
        let expectedCheckpoint = AppSurfaceStorage.baselineCheckpointPath(
            projectRoot: repo.path,
            surface: "ios",
            screen: "inbox",
            appearance: "light",
            home: home
        ).path

        #expect(firstLight.latestImagePath == captureA.appendingPathComponent("inbox-light.png").path)
        #expect(firstLight.baselineImagePath == expectedCheckpoint)
        #expect(firstLight.baselineImagePath != firstLight.latestImagePath)
        #expect(try Data(contentsOf: URL(fileURLWithPath: expectedCheckpoint)) == Self.minimalPNG)

        try Self.alternatePNG.write(to: captureB.appendingPathComponent("inbox-light.png"))
        let indexB = AppCaptureIndex(
            schema: AppCaptureIndex.schemaName,
            surface: "ios",
            device: "iPhone 16",
            os: "18.0",
            stateKey: "s-bbb222",
            commit: "bbb222",
            capturedAt: "2026-01-02T00:00:00Z",
            captures: [
                AppCaptureEntry(screen: "inbox", appearance: "light", file: "inbox-light.png", commit: "bbb222", capturedAt: "2026-01-02T00:00:00Z"),
            ]
        )
        let setB = AppCaptureSet(index: indexB, folder: captureB.path, isStale: false)

        let secondBoards = AppSurfaceStorage.layoutAppArtboards(
            surface: surface,
            captures: setB,
            originY: 0,
            projectRoot: repo.path,
            home: home
        )
        let secondLight = try #require(secondBoards.first(where: { $0.appearance == "light" }))

        #expect(secondLight.latestImagePath == captureB.appendingPathComponent("inbox-light.png").path)
        #expect(secondLight.baselineImagePath == expectedCheckpoint)
        #expect(try Data(contentsOf: URL(fileURLWithPath: expectedCheckpoint)) == Self.minimalPNG)

        let updatedPath = AppSurfaceStorage.saveBaselineCheckpoint(
            fromImagePath: captureB.appendingPathComponent("inbox-light.png").path,
            projectRoot: repo.path,
            surface: "ios",
            screen: "inbox",
            appearance: "light",
            home: home
        )
        #expect(updatedPath == expectedCheckpoint)
        #expect(try Data(contentsOf: URL(fileURLWithPath: expectedCheckpoint)) == Self.alternatePNG)
    }

    @Test("QuestionOption preserves reversible flag and defaults to true when absent")
    func questionOptionReversibleDecoding() throws {
        let json = """
        {
          "id": 42,
          "text": "How should we rotate sessions?",
          "recap": "Tokens expire next week.",
          "options": [
            { "id": "gradual", "label": "Gradual", "consequence": "24h overlap", "recommended": true, "reversible": true },
            { "id": "wipe", "label": "Wipe now", "consequence": "Signs everyone out", "recommended": false, "reversible": false },
            { "id": "legacy", "label": "Default", "consequence": "No flag" }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(TaskQuestion.self, from: Data(json.utf8))
        #expect(decoded.options.count == 3)
        #expect(decoded.options[0].reversible == true)
        #expect(decoded.options[1].reversible == false)
        #expect(decoded.options[2].reversible == true)
    }

    @Test("ApprovalPlanDigest strips internal CLI flags and c-prefixed requirement IDs")
    func approvalPlanDigestSanitizesInternalTokens() {
        let digest = ApprovalPlanDigest.parse(from: [
            ApprovalTerm(label: "Goal", words: "Fix spacing in /Users/alex/worktree/checkout.tsx --dangerously-skip-permissions"),
            ApprovalTerm(label: "Agent", words: "FULL permissions; claude runs with --dangerously-skip-permissions"),
            ApprovalTerm(label: "Done when", words: "c1: CTA aligns with summary card (shown in a screenshot)\nc2 - No overflow on 390px (runs automatically)"),
        ])
        #expect(digest.plainGoal == "Fix spacing in")
        #expect(digest.elevatedScopeLine == "Can run commands in this project copy")
        #expect(digest.checks.map(\.text) == ["CTA aligns with summary card", "No overflow on 390px"])
    }
}
