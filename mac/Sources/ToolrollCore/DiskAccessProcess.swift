import Darwin
import Foundation

public struct ServicePermissions: Sendable, Equatable {
    public let item: URL?
    public let granted: Bool?
    public let phoneReached: Bool

    public init(item: URL?, granted: Bool?, phoneReached: Bool = false) {
        self.item = item
        self.granted = granted
        self.phoneReached = phoneReached
    }
}

struct DiskAccessProcess {
    let pid: pid_t
    let parent: pid_t
    let executable: URL

    static func running(_ pid: pid_t) -> Self? {
        var info = proc_bsdshortinfo()
        let size = Int32(MemoryLayout.size(ofValue: info))
        var path = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        guard proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &info, size) == size,
              info.pbsi_uid == getuid(), let parent = pid_t(exactly: info.pbsi_ppid),
              proc_pidpath(pid, &path, UInt32(path.count)) > 0,
              let name = String(bytes: path.prefix { $0 != 0 }.map(UInt8.init(bitPattern:)), encoding: .utf8), name.hasPrefix("/") else { return nil }
        let url = URL(fileURLWithPath: name, isDirectory: false)
        guard url.resolvingSymlinksInPath().path == name, FileManager.default.isExecutableFile(atPath: name) else { return nil }
        return Self(pid: pid, parent: parent, executable: url)
    }

    static func holder(pid: pid_t, appPID: pid_t, bundle: URL, lookup: (pid_t) -> Self?) -> URL? {
        var current = pid
        var visited = Set<pid_t>()
        while current > 1, visited.count < 16, visited.insert(current).inserted {
            if current == appPID { return bundle.pathExtension == "app" ? bundle : nil }
            guard let process = lookup(current), process.pid == current else { return nil }
            let file = process.executable
            let directory = file.deletingLastPathComponent()
            if directory.lastPathComponent == "MacOS", directory.deletingLastPathComponent().lastPathComponent == "Contents" {
                let app = directory.deletingLastPathComponent().deletingLastPathComponent()
                if app.pathExtension == "app" { return app }
            }
            if process.parent == 1, file.lastPathComponent == "node" { return file }
            current = process.parent
        }
        return nil
    }
}
