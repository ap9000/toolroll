import Darwin
import Foundation

public enum ToolrollCLIShim {
    public static let marker = "# toolroll-mac-cli-shim"

    public enum InstallResult: Equatable, Sendable {
        case installed(path: String, pathAlreadyConfigured: Bool, shadowedBy: String?)
        case refused(String)
    }

    public static func shimPath(home: String = FileManager.default.homeDirectoryForCurrentUser.path) -> String {
        "\(home)/.local/bin/toolroll"
    }

    public static func isInstalled(
        home: String = FileManager.default.homeDirectoryForCurrentUser.path,
        fileManager: FileManager = .default
    ) -> Bool {
        let target = shimPath(home: home)
        guard !isSymlink(atPath: target),
              fileManager.isExecutableFile(atPath: target),
              let body = try? String(contentsOfFile: target, encoding: .utf8)
        else {
            return false
        }
        return body.contains(marker)
    }

    public static func install(
        bundleURL: URL = Bundle.main.bundleURL,
        home: String = FileManager.default.homeDirectoryForCurrentUser.path,
        envPATH: String? = ProcessInfo.processInfo.environment["PATH"],
        fileManager: FileManager = .default
    ) -> InstallResult {
        let resolvedBundle = bundleURL.standardizedFileURL.resolvingSymlinksInPath().path
        if resolvedBundle.hasPrefix("/Volumes/") || resolvedBundle.contains("/AppTranslocation/") {
            return .refused("Move Toolroll.app to Applications first, then install the CLI.")
        }

        let resourcesDir = (resolvedBundle as NSString).appendingPathComponent("Contents/Resources")
        let launcherPath = (resourcesDir as NSString).appendingPathComponent("bin/toolroll")
        let nodePath = (resourcesDir as NSString).appendingPathComponent("daemon/node")
        let cliPath = (resourcesDir as NSString).appendingPathComponent("daemon/dist/bin.js")

        let execLine: String
        if fileManager.isExecutableFile(atPath: launcherPath) {
            execLine = "exec \(shellQuote(launcherPath)) \"$@\""
        } else if fileManager.isExecutableFile(atPath: nodePath), fileManager.fileExists(atPath: cliPath) {
            execLine = "exec \(shellQuote(nodePath)) \(shellQuote(cliPath)) \"$@\""
        } else {
            return .refused("This copy of Toolroll doesn’t include a bundled CLI runtime.")
        }

        let binDir = "\(home)/.local/bin"
        let target = shimPath(home: home)

        if isSymlink(atPath: target) {
            return .refused("A symlink already exists at \(target). Remove it first to point it at Toolroll.app.")
        }
        if fileManager.fileExists(atPath: target) {
            guard let existing = try? String(contentsOfFile: target, encoding: .utf8), existing.contains(marker) else {
                return .refused("An existing file at \(target) wasn’t created by Toolroll. Refusing to overwrite it.")
            }
        }

        do {
            try fileManager.createDirectory(atPath: binDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o755])
            let script = "#!/bin/sh\n\(marker)\nset -eu\n\(execLine)\n"
            let tmpPath = "\(binDir)/.toolroll.tmp.\(ProcessInfo.processInfo.processIdentifier).\(UUID().uuidString)"
            try script.write(toFile: tmpPath, atomically: true, encoding: .utf8)
            try fileManager.setAttributes([.posixPermissions: 0o755], ofItemAtPath: tmpPath)
            if rename(tmpPath, target) != 0 {
                let code = errno
                try? fileManager.removeItem(atPath: tmpPath)
                return .refused("Could not write \(target): \(String(cString: strerror(code))).")
            }
        } catch {
            return .refused("Could not install CLI at \(target): \(error.localizedDescription)")
        }

        let pathEntries = (envPATH ?? "").split(separator: ":").map(String.init).filter { !$0.isEmpty }
        let configured = pathEntries.contains { $0 == binDir || $0 == "$HOME/.local/bin" }
        var shadowedBy: String?
        for dir in pathEntries {
            if dir == binDir || dir == "$HOME/.local/bin" { break }
            let candidate = (dir as NSString).appendingPathComponent("toolroll")
            if candidate != target, fileManager.isExecutableFile(atPath: candidate) {
                shadowedBy = candidate
                break
            }
        }
        return .installed(path: target, pathAlreadyConfigured: configured, shadowedBy: shadowedBy)
    }

    private static func isSymlink(atPath path: String) -> Bool {
        var st = stat()
        guard lstat(path, &st) == 0 else { return false }
        return (st.st_mode & S_IFMT) == S_IFLNK
    }

    private static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
