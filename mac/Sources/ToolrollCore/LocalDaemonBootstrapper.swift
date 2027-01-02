import Foundation

public struct BundledDaemonManifest: Decodable, Equatable, Sendable {
    public let version: String
    public let commit: String?
    public let nodeVersion: String?
    public let arches: [String]?
}

public enum LocalDaemonLaunchPlan: Equatable, Sendable {
    case bundledScript(nodePath: String, cliPath: String)
    case cliBinary(path: String)
    case npxFallback(npxPath: String)
    case missingRuntime(installCommand: String)

    public var supportsSilentAutoStart: Bool {
        switch self {
        case .bundledScript, .cliBinary:
            return true
        case .npxFallback, .missingRuntime:
            return false
        }
    }
}

public struct LocalDaemonBootstrapResult: @unchecked Sendable {
    public let connected: Bool
    public let credentials: LocalSessionCredentials?
    public let passwordProtected: LocalConsoleDescriptor?
    public let process: Process?
    public let message: String
    public let installCommand: String?
    public let logPath: String?

    public init(
        connected: Bool,
        credentials: LocalSessionCredentials?,
        passwordProtected: LocalConsoleDescriptor? = nil,
        process: Process?,
        message: String,
        installCommand: String? = nil,
        logPath: String? = nil
    ) {
        self.connected = connected
        self.credentials = credentials
        self.passwordProtected = passwordProtected
        self.process = process
        self.message = message
        self.installCommand = installCommand
        self.logPath = logPath
    }
}

public enum LocalDaemonBootstrapper {
    public static let recommendedInstallCommand = "brew install --cask ap9000/toolroll/toolroll"
    public static let cliInstallCommand = "curl -fsSL https://raw.githubusercontent.com/ap9000/toolroll/main/install.sh | sh"

    public static func enrichedPATH(
        base: String? = ProcessInfo.processInfo.environment["PATH"],
        home: String = FileManager.default.homeDirectoryForCurrentUser.path,
        fileManager: FileManager = .default
    ) -> String {
        var dirs: [String] = [
            "\(home)/.local/bin",
            "\(home)/.bun/bin",
            "\(home)/.gemini/bin",
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            "/usr/local/sbin",
            "\(home)/.grok/bin",
            "\(home)/.npm-global/bin",
            "\(home)/Library/pnpm",
            "\(home)/.volta/bin",
            "\(home)/.asdf/shims",
            "\(home)/.local/share/mise/shims",
        ]

        dirs.append(contentsOf: versionedNodeBins(
            root: "\(home)/.nvm/versions/node",
            suffix: "bin",
            fileManager: fileManager
        ))
        dirs.append(contentsOf: versionedNodeBins(
            root: "\(home)/Library/Application Support/fnm/node-versions",
            suffix: "installation/bin",
            fileManager: fileManager
        ))

        if let base, !base.isEmpty {
            dirs.append(contentsOf: base.split(separator: ":").map(String.init))
        }

        dirs.append(contentsOf: ["/usr/bin", "/bin", "/usr/sbin", "/sbin"])

        var seen = Set<String>()
        var unique: [String] = []
        for dir in dirs where !dir.isEmpty {
            if seen.insert(dir).inserted {
                unique.append(dir)
            }
        }
        return unique.joined(separator: ":")
    }

    private static func versionedNodeBins(
        root: String,
        suffix: String,
        fileManager: FileManager
    ) -> [String] {
        guard let entries = try? fileManager.contentsOfDirectory(atPath: root) else { return [] }
        let sorted = entries.sorted { lhs, rhs in
            compareSemver(lhs, rhs) == .orderedDescending
        }
        return sorted.map { "\(root)/\($0)/\(suffix)" }
    }

    static func compareSemver(_ lhs: String, _ rhs: String) -> ComparisonResult {
        let lParts = lhs.trimmingCharacters(in: CharacterSet(charactersIn: "vV"))
            .split(separator: ".")
            .map { Int($0) ?? 0 }
        let rParts = rhs.trimmingCharacters(in: CharacterSet(charactersIn: "vV"))
            .split(separator: ".")
            .map { Int($0) ?? 0 }
        let count = max(lParts.count, rParts.count)
        for index in 0..<count {
            let lv = index < lParts.count ? lParts[index] : 0
            let rv = index < rParts.count ? rParts[index] : 0
            if lv != rv {
                return lv < rv ? .orderedAscending : .orderedDescending
            }
        }
        return lhs.compare(rhs)
    }

    public static func findExecutable(
        named binary: String,
        searchPath: String,
        isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }
    ) -> String? {
        for dir in searchPath.split(separator: ":").map(String.init) where !dir.isEmpty {
            let full = (dir as NSString).appendingPathComponent(binary)
            if isExecutable(full) {
                return full
            }
        }
        return nil
    }

    public static func locateToolrollBinary(
        home: String = FileManager.default.homeDirectoryForCurrentUser.path,
        env: [String: String] = ProcessInfo.processInfo.environment,
        isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }
    ) -> String? {
        let searchPath = enrichedPATH(base: env["PATH"], home: home)
        return findExecutable(named: "toolroll", searchPath: searchPath, isExecutable: isExecutable)
    }

    public static func resolvePlan(
        home: String = FileManager.default.homeDirectoryForCurrentUser.path,
        bundleResourcePath: String? = Bundle.main.resourcePath,
        env: [String: String] = ProcessInfo.processInfo.environment,
        isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) },
        fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) },
        trust: (String) -> String? = { EngineBinary.trustedPath($0) }
    ) -> LocalDaemonLaunchPlan {
        let searchPath = enrichedPATH(base: env["PATH"], home: home)

        if let resourceRoot = bundleResourcePath, !resourceRoot.isEmpty {
            let bundledCli = (resourceRoot as NSString).appendingPathComponent("daemon/dist/bin.js")
            if fileExists(bundledCli) {
                let bundledNode = (resourceRoot as NSString).appendingPathComponent("daemon/node")
                if isExecutable(bundledNode) {
                    return .bundledScript(nodePath: bundledNode, cliPath: bundledCli)
                }
                if let systemNode = findExecutable(named: "node", searchPath: searchPath, isExecutable: isExecutable) {
                    return .bundledScript(nodePath: systemNode, cliPath: bundledCli)
                }
            }
        }

        if let bin = findExecutable(named: "toolroll", searchPath: searchPath, isExecutable: isExecutable),
           let installed = trust(bin)
        {
            return .cliBinary(path: installed)
        }

        if let npx = findExecutable(named: "npx", searchPath: searchPath, isExecutable: isExecutable),
           findExecutable(named: "node", searchPath: searchPath, isExecutable: isExecutable) != nil
        {
            return .npxFallback(npxPath: npx)
        }

        return .missingRuntime(installCommand: recommendedInstallCommand)
    }

    public static func hasBundledDaemon(
        bundleResourcePath: String? = Bundle.main.resourcePath,
        isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) },
        fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
    ) -> Bool {
        guard let resourceRoot = bundleResourcePath, !resourceRoot.isEmpty else { return false }
        let bundledCli = (resourceRoot as NSString).appendingPathComponent("daemon/dist/bin.js")
        let bundledNode = (resourceRoot as NSString).appendingPathComponent("daemon/node")
        return fileExists(bundledCli) && isExecutable(bundledNode)
    }

    public static func bundledDaemonManifest(
        bundleResourcePath: String? = Bundle.main.resourcePath
    ) -> BundledDaemonManifest? {
        guard let resourceRoot = bundleResourcePath, !resourceRoot.isEmpty else { return nil }
        let manifestPath = (resourceRoot as NSString).appendingPathComponent("daemon/manifest.json")
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: manifestPath)) else { return nil }
        return try? JSONDecoder().decode(BundledDaemonManifest.self, from: data)
    }

    public static func bundledDaemonVersion(
        bundleResourcePath: String? = Bundle.main.resourcePath
    ) -> String? {
        if let version = bundledDaemonManifest(bundleResourcePath: bundleResourcePath)?.version, !version.isEmpty {
            return version
        }
        guard let resourceRoot = bundleResourcePath, !resourceRoot.isEmpty else { return nil }
        let pkgPath = (resourceRoot as NSString).appendingPathComponent("daemon/package.json")
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: pkgPath)),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let version = object["version"] as? String, !version.isEmpty
        else {
            return nil
        }
        return version
    }

    public static func shouldRefreshBundledDaemon(
        runningVersion: String?,
        bundledVersion: String?,
        activeWorkCount: Int,
        isManagedBundledService: Bool
    ) -> Bool {
        guard isManagedBundledService,
              activeWorkCount == 0,
              let runningVersion, !runningVersion.isEmpty,
              let bundledVersion, !bundledVersion.isEmpty
        else {
            return false
        }
        return compareSemver(runningVersion, bundledVersion) == .orderedAscending
    }

    public static func canAutoStart(
        home: String = FileManager.default.homeDirectoryForCurrentUser.path,
        bundleResourcePath: String? = Bundle.main.resourcePath
    ) -> Bool {
        resolvePlan(home: home, bundleResourcePath: bundleResourcePath).supportsSilentAutoStart
    }

    public static func canAutoStartLocally(
        home: String = FileManager.default.homeDirectoryForCurrentUser.path,
        bundleResourcePath: String? = Bundle.main.resourcePath,
        env: [String: String] = ProcessInfo.processInfo.environment
    ) -> Bool {
        if canAutoStart(home: home, bundleResourcePath: bundleResourcePath) {
            return true
        }
        return locateToolrollBinary(home: home, env: env) != nil
    }

    public static func defaultDatabasePath(
        home: String = FileManager.default.homeDirectoryForCurrentUser.path,
        env: [String: String] = ProcessInfo.processInfo.environment,
        fileExists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
    ) -> String {
        if let envDb = env["TOOLROLL_DB"], !envDb.isEmpty {
            return envDb
        }
        let xdg = env["XDG_CONFIG_HOME"]
        let configRoot = (xdg != nil && !(xdg ?? "").isEmpty) ? xdg! : "\(home)/.config"
        let candidates = [
            "\(configRoot)/nightorders/orders.db",
            "\(configRoot)/toolroll/orders.db",
            "\(configRoot)/standing-orders/orders.db",
        ]
        if let existing = candidates.first(where: fileExists) {
            return existing
        }
        return "\(configRoot)/nightorders/orders.db"
    }

    public static func daemonLogURL(
        home: String = FileManager.default.homeDirectoryForCurrentUser.path
    ) -> URL {
        URL(fileURLWithPath: home)
            .appendingPathComponent("Library/Logs/Toolroll", isDirectory: true)
            .appendingPathComponent("daemon.log")
    }

    public static func launchSpec(
        for plan: LocalDaemonLaunchPlan,
        databasePath: String,
        existingDatabase: Bool
    ) -> (executable: String, arguments: [String])? {
        var upArgs = ["up", "--laptop", "--no-open"]
        if existingDatabase {
            upArgs.append(contentsOf: ["--db", databasePath])
        }
        switch plan {
        case .bundledScript(let nodePath, let cliPath):
            return (nodePath, [cliPath] + upArgs)
        case .cliBinary(let path):
            return (path, upArgs)
        case .npxFallback(let npxPath):
            return (npxPath, ["--yes", "toolroll"] + upArgs)
        case .missingRuntime:
            return nil
        }
    }

    public static func startAndConnect(
        allowNpxFallback: Bool = false,
        allowLocalCLIFallback: Bool = true,
        timeoutSeconds: Double = 10.0,
        session: URLSession = .shared
    ) async -> LocalDaemonBootstrapResult {
        await LocalDaemonStartCoordinator.shared.startAndConnect(
            allowNpxFallback: allowNpxFallback,
            allowLocalCLIFallback: allowLocalCLIFallback,
            timeoutSeconds: timeoutSeconds,
            session: session
        )
    }

    public static func terminateTrackedChild() async {
        await LocalDaemonStartCoordinator.shared.terminateTrackedChild()
    }

    static func performStartAndConnect(
        allowNpxFallback: Bool,
        allowLocalCLIFallback: Bool,
        timeoutSeconds: Double,
        session: URLSession,
        existingChild: Process?,
        existingLogPath: String?
    ) async -> (result: LocalDaemonBootstrapResult, trackedChild: Process?, trackedLogPath: String?) {
        guard await prepareLocalConnection() else {
            return (LocalDaemonBootstrapResult(connected: false, credentials: nil, process: existingChild,
                    message: "Toolroll is still restarting. Try connecting again shortly."), existingChild, existingLogPath)
        }
        if let existing = await LocalConsoleConnector.discoverAndConnect(session: session) {
            let liveChild = existingChild?.isRunning == true ? existingChild : nil
            return (
                LocalDaemonBootstrapResult(
                    connected: true,
                    credentials: existing,
                    process: liveChild,
                    message: "Connected to Local Toolroll at \(existing.origin).",
                    logPath: existingLogPath
                ),
                liveChild,
                liveChild != nil ? existingLogPath : nil
            )
        }
        if let protected = await LocalConsoleConnector.discoverPasswordProtectedConsoleAsync() {
            let liveChild = existingChild?.isRunning == true ? existingChild : nil
            return (
                LocalDaemonBootstrapResult(
                    connected: false,
                    credentials: nil,
                    passwordProtected: protected,
                    process: liveChild,
                    message: "Sign in to Local Toolroll at \(protected.origin).",
                    logPath: existingLogPath
                ),
                liveChild,
                liveChild != nil ? existingLogPath : nil
            )
        }

        let proc: Process
        let logURL: URL
        if let existingChild, existingChild.isRunning {
            proc = existingChild
            logURL = existingLogPath.map { URL(fileURLWithPath: $0) } ?? daemonLogURL()
        } else {
            let home = FileManager.default.homeDirectoryForCurrentUser.path
            let env = ProcessInfo.processInfo.environment
            let resolvedPlan = resolvePlan(home: home, bundleResourcePath: Bundle.main.resourcePath, env: env)
            let plan: LocalDaemonLaunchPlan
            if !resolvedPlan.supportsSilentAutoStart,
               allowLocalCLIFallback,
               let localBin = locateToolrollBinary(home: home, env: env)
            {
                plan = .cliBinary(path: localBin)
            } else {
                plan = resolvedPlan
            }

            if case .missingRuntime(let installCmd) = plan {
                return (
                    LocalDaemonBootstrapResult(
                        connected: false,
                        credentials: nil,
                        process: nil,
                        message: "Install the Toolroll CLI once to run locally on this Mac.",
                        installCommand: installCmd
                    ),
                    nil,
                    nil
                )
            }

            if case .npxFallback = plan, !allowNpxFallback {
                return (
                    LocalDaemonBootstrapResult(
                        connected: false,
                        credentials: nil,
                        process: nil,
                        message: "Toolroll CLI isn't installed yet. Click Start Local Engine or install with Homebrew.",
                        installCommand: recommendedInstallCommand
                    ),
                    nil,
                    nil
                )
            }

            let dbPath = defaultDatabasePath(home: home, env: env)
            let dbExists = FileManager.default.fileExists(atPath: dbPath)
            guard let spec = launchSpec(for: plan, databasePath: dbPath, existingDatabase: dbExists) else {
                return (
                    LocalDaemonBootstrapResult(
                        connected: false,
                        credentials: nil,
                        process: nil,
                        message: "Install the Toolroll CLI once to run locally on this Mac.",
                        installCommand: recommendedInstallCommand
                    ),
                    nil,
                    nil
                )
            }

            logURL = daemonLogURL(home: home)
            let logHandle = openLogHandle(at: logURL)
            defer { try? logHandle?.close() }

            let launched = Process()
            launched.executableURL = URL(fileURLWithPath: spec.executable)
            launched.arguments = spec.arguments
            var procEnv = env
            procEnv.removeValue(forKey: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE")
            procEnv.removeValue(forKey: "AGY_ACP_FORCE_FILE_STORAGE")
            procEnv.removeValue(forKey: "AGY_ACP_FORCE_FILE_TOKEN_STORAGE")
            procEnv["TOOLROLL_USE_PROCESS_PATH"] = "1"
            procEnv["PATH"] = enrichedPATH(base: env["PATH"], home: home)
            launched.environment = procEnv
            launched.standardInput = FileHandle.nullDevice
            launched.standardOutput = logHandle ?? FileHandle.nullDevice
            launched.standardError = logHandle ?? FileHandle.nullDevice

            do {
                try launched.run()
            } catch {
                return (
                    LocalDaemonBootstrapResult(
                        connected: false,
                        credentials: nil,
                        process: nil,
                        message: "Could not start local engine: \(error.localizedDescription)",
                        logPath: logURL.path
                    ),
                    nil,
                    nil
                )
            }
            proc = launched
        }

        let deadline = Date().addingTimeInterval(max(2.0, timeoutSeconds))
        while Date() < deadline {
            try? await Task.sleep(nanoseconds: 350_000_000)
            if let creds = await LocalConsoleConnector.discoverAndConnect(session: session) {
                return (
                    LocalDaemonBootstrapResult(
                        connected: true,
                        credentials: creds,
                        process: proc,
                        message: "Connected to Local Toolroll at \(creds.origin).",
                        logPath: logURL.path
                    ),
                    proc,
                    logURL.path
                )
            }
            if let protected = await LocalConsoleConnector.discoverPasswordProtectedConsoleAsync() {
                return (
                    LocalDaemonBootstrapResult(
                        connected: false,
                        credentials: nil,
                        passwordProtected: protected,
                        process: proc,
                        message: "Sign in to Local Toolroll at \(protected.origin).",
                        logPath: logURL.path
                    ),
                    proc,
                    logURL.path
                )
            }
            if !proc.isRunning {
                let tail = readLogTail(at: logURL)
                let suffix = tail.isEmpty ? "exit \(proc.terminationStatus)" : tail
                return (
                    LocalDaemonBootstrapResult(
                        connected: false,
                        credentials: nil,
                        process: nil,
                        message: "Local engine stopped during startup: \(suffix)",
                        logPath: logURL.path
                    ),
                    nil,
                    nil
                )
            }
        }

        return (
            LocalDaemonBootstrapResult(
                connected: false,
                credentials: nil,
                process: proc,
                message: "Local engine is still starting… click Rescan in a moment.",
                logPath: logURL.path
            ),
            proc,
            logURL.path
        )
    }

    public static func cliCommandSpec(
        subcommand: [String],
        home: String = FileManager.default.homeDirectoryForCurrentUser.path,
        bundleResourcePath: String? = Bundle.main.resourcePath,
        env: [String: String] = ProcessInfo.processInfo.environment
    ) -> (executable: String, arguments: [String])? {
        let plan = resolvePlan(home: home, bundleResourcePath: bundleResourcePath, env: env)
        switch plan {
        case .bundledScript(let nodePath, let cliPath):
            return (nodePath, [cliPath] + subcommand)
        case .cliBinary(let path):
            return (path, subcommand)
        case .npxFallback, .missingRuntime:
            if let bin = locateToolrollBinary(home: home, env: env) {
                return (bin, subcommand)
            }
            return nil
        }
    }

    public static func addLocalRepositoryViaCLI(
        path folderPath: String,
        home: String = FileManager.default.homeDirectoryForCurrentUser.path,
        bundleResourcePath: String? = Bundle.main.resourcePath,
        env: [String: String] = ProcessInfo.processInfo.environment
    ) async throws -> String {
        guard let spec = cliCommandSpec(
            subcommand: ["repos", "add", folderPath],
            home: home,
            bundleResourcePath: bundleResourcePath,
            env: env
        ) else {
            throw ToolrollClientError.refused("Could not locate the local Toolroll CLI to add this repository.")
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: spec.executable)
        proc.arguments = spec.arguments
        var procEnv = env
        procEnv.removeValue(forKey: "AGY_CLI_FORCE_FILE_TOKEN_STORAGE")
        procEnv.removeValue(forKey: "AGY_ACP_FORCE_FILE_STORAGE")
        procEnv.removeValue(forKey: "AGY_ACP_FORCE_FILE_TOKEN_STORAGE")
        procEnv["TOOLROLL_USE_PROCESS_PATH"] = "1"
        procEnv["PATH"] = enrichedPATH(base: env["PATH"], home: home)
        proc.environment = procEnv
        proc.standardInput = FileHandle.nullDevice

        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe
        let outDrain = PipeDrain(outPipe)
        let errDrain = PipeDrain(errPipe)

        return try await withCheckedThrowingContinuation { continuation in
            proc.terminationHandler = { finished in
                let outText = outDrain.finishText()
                let errText = errDrain.finishText()
                if finished.terminationStatus == 0 {
                    let folderName = (folderPath as NSString).lastPathComponent
                    let message = outText.split(whereSeparator: \.isNewline).first.map(String.init) ?? "Added project \(folderName)."
                    continuation.resume(returning: message)
                } else {
                    let detail = !errText.isEmpty ? errText : (!outText.isEmpty ? outText : "Could not add project (exit \(finished.terminationStatus)).")
                    continuation.resume(throwing: ToolrollClientError.refused(detail))
                }
            }
            do {
                try proc.run()
            } catch {
                _ = outDrain.finish(); _ = errDrain.finish()
                continuation.resume(throwing: ToolrollClientError.refused("Could not run Toolroll CLI: \(error.localizedDescription)"))
            }
        }
    }

    private static func openLogHandle(at url: URL) -> FileHandle? {
        let fm = FileManager.default
        let dir = url.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        if !fm.fileExists(atPath: url.path) {
            fm.createFile(atPath: url.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        guard let handle = try? FileHandle(forWritingTo: url) else { return nil }
        _ = try? handle.seekToEnd()
        return handle
    }

    private static func readLogTail(at url: URL) -> String {
        guard let text = try? String(contentsOf: url, encoding: .utf8) else { return "" }
        let lines = text.split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return lines.suffix(2).joined(separator: " — ")
    }
}

public actor LocalDaemonStartCoordinator {
    public typealias StartRunner = @Sendable (
        Bool,
        Bool,
        Double,
        URLSession,
        Process?,
        String?
    ) async -> (result: LocalDaemonBootstrapResult, trackedChild: Process?, trackedLogPath: String?)

    public static let shared = LocalDaemonStartCoordinator(runner: LocalDaemonBootstrapper.performStartAndConnect)

    private let runner: StartRunner
    private var inFlightTask: Task<LocalDaemonBootstrapResult, Never>?
    private var trackedChild: Process?
    private var trackedLogPath: String?

    public init(runner: @escaping StartRunner) {
        self.runner = runner
    }

    public func startAndConnect(
        allowNpxFallback: Bool = false,
        allowLocalCLIFallback: Bool = true,
        timeoutSeconds: Double = 10.0,
        session: URLSession = .shared
    ) async -> LocalDaemonBootstrapResult {
        if let existing = inFlightTask {
            return await existing.value
        }
        let existingChild = trackedChild?.isRunning == true ? trackedChild : nil
        let existingLog = existingChild != nil ? trackedLogPath : nil
        let run = runner
        let task = Task<LocalDaemonBootstrapResult, Never> {
            let outcome = await run(
                allowNpxFallback,
                allowLocalCLIFallback,
                timeoutSeconds,
                session,
                existingChild,
                existingLog
            )
            self.recordOutcome(child: outcome.trackedChild, logPath: outcome.trackedLogPath)
            return outcome.result
        }
        inFlightTask = task
        let result = await task.value
        inFlightTask = nil
        return result
    }

    private func recordOutcome(child: Process?, logPath: String?) {
        if let child, child.isRunning {
            trackedChild = child
            trackedLogPath = logPath
        } else {
            trackedChild = nil
            trackedLogPath = nil
        }
    }

    public func terminateTrackedChild() async {
        if let inFlightTask {
            _ = await inFlightTask.value
        }
        guard let child = trackedChild else { return }
        if child.isRunning {
            child.terminate()
            for _ in 0..<20 {
                if !child.isRunning { break }
                try? await Task.sleep(for: .milliseconds(200))
            }
        }
        trackedChild = nil
        trackedLogPath = nil
    }
}
