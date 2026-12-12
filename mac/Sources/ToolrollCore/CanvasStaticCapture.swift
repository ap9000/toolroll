import CryptoKit
import Darwin
import Foundation

public struct CanvasStaticCapture: Sendable {
    public struct Page: Sendable {
        public let path: String
        public let file: String
        public let html: String
    }

    private struct Route: Codable, Equatable {
        let file: String
        let path: String
        let sha256: String
    }

    private struct Terms: Codable, Equatable {
        let schema: String
        let project: String
        let surface: String
        let executable: String
        let arguments: [String]
        let viewports: [String]
        let routes: [Route]
    }

    struct Settings: Codable {
        let digest: String
        let terms: String
    }

    public enum Problem: LocalizedError {
        case selection, document, changed, settings

        public var errorDescription: String? {
            switch self {
            case .selection: "Choose up to 10 HTML files in the project with distinct page names."
            case .document: "Use static HTML with inline styles and embedded images. Remove scripts, links to resources and redirects."
            case .changed: "The selected files changed. Choose them again."
            case .settings: "Check access to your Toolroll settings folder."
            }
        }
    }

    public let pages: [Page]
    public let digest: String
    public let project: String
    private let terms: String
    private let home: URL

    static func canonical(_ path: String) -> String? {
        guard !path.utf8.contains(0), let name = realpath(path, nil) else { return nil }
        defer { free(name) }
        return String(validatingCString: name)
    }

    static func hash(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    static func read(_ path: String, settings: Bool = false) throws -> Data {
        let fd = open(path, O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw Problem.changed }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var st = stat()
        let limit = settings ? 32 * 1024 : 2 * 1024 * 1024
        guard fstat(fd, &st) == 0, st.st_mode & S_IFMT == S_IFREG, st.st_nlink == 1,
              !settings || (st.st_uid == getuid() && st.st_mode & 0o022 == 0),
              st.st_size > 0, st.st_size <= limit,
              let data = try file.read(upToCount: limit + 1), data.count == st.st_size else { throw Problem.changed }
        return data
    }

    static func settingsFile(project: String, home: URL, create: Bool) throws -> URL {
        var folder = home
        for part in [".config", "toolroll", "canvas"] {
            folder.appendPathComponent(part, isDirectory: true)
            guard !folder.path.hasPrefix(project + "/"), folder.path != project else { throw Problem.settings }
            if create && mkdir(folder.path, 0o700) != 0 && errno != EEXIST { throw Problem.settings }
            let fd = open(folder.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
            guard fd >= 0 else { throw Problem.settings }
            defer { close(fd) }
            var st = stat()
            guard fstat(fd, &st) == 0, st.st_uid == getuid(), st.st_mode & 0o022 == 0 else { throw Problem.settings }
        }
        guard !project.hasPrefix(folder.path + "/") else { throw Problem.settings }
        return folder.appendingPathComponent(hash(Data(project.utf8)) + ".json")
    }

    public init(project: String, files: [URL], home: URL = FileManager.default.homeDirectoryForCurrentUser) throws {
        guard (1...10).contains(files.count), project.hasPrefix("/"), project != "/",
              Self.canonical(project) == project else { throw Problem.selection }
        var selected: [Page] = []
        var routes: [Route] = []
        var slugs = Set<String>()
        for url in files {
            guard url.isFileURL, url.path.hasPrefix(project + "/") else { throw Problem.selection }
            let file = String(url.path.dropFirst(project.count + 1))
            let parts = file.components(separatedBy: "/")
            guard file.count <= 500, parts.count <= 9, file.hasSuffix(".html"), !file.contains(".."),
                  parts.allSatisfy({ $0.range(of: #"^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\z"#, options: .regularExpression) != nil })
            else { throw Problem.selection }
            let stem = url.deletingPathExtension().lastPathComponent
            let path = stem == "index" ? "/" : "/" + stem
            guard path.count <= 100, !stem.contains("."),
                  slugs.insert(CanvasArtboard(route: path, path: path, x: 0, y: 0, width: 1, height: 1).slug).inserted
            else { throw Problem.selection }
            let bytes = try Self.read(project + "/" + file)
            guard let html = String(data: bytes, encoding: .utf8), !html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  html.range(of: #"\x00|<(?:script|link|base|i?frame|object|embed|portal)\b|http-equiv"#, options: [.caseInsensitive, .regularExpression]) == nil
            else { throw Problem.document }
            selected.append(Page(path: path, file: file, html: html))
            routes.append(Route(file: file, path: path, sha256: Self.hash(bytes)))
        }
        let value = Terms(schema: "toolroll.canvas-static/v1", project: project, surface: "web",
                          executable: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                          arguments: ["--headless=new", "--disable-gpu", "--hide-scrollbars"],
                          viewports: ["1440x900", "390x844"], routes: routes)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(value)
        terms = String(decoding: data, as: UTF8.self)
        digest = Self.hash(data)
        self.home = home
        self.project = project
        pages = selected
    }

    public func approve() throws {
        let current = try Self(project: project, files: pages.map { URL(fileURLWithPath: project + "/" + $0.file) }, home: home)
        guard current.digest == digest else { throw Problem.changed }
        try Self.save(project: project, home: home, digest: digest, terms: terms)
    }

    static func save(project: String, home: URL, digest: String, terms: String) throws {
        let file = try settingsFile(project: project, home: home, create: true)
        let settings = try JSONEncoder().encode(Settings(digest: digest, terms: terms))
        try settings.write(to: file, options: .atomic)
    }

    public static func savedDigest(project: String, home: URL = FileManager.default.homeDirectoryForCurrentUser) -> String? {
        savedSettings(project: project, home: home)?.digest
    }

    static func savedSettings(project: String, home: URL) -> Settings? {
        guard let file = try? settingsFile(project: project, home: home, create: false),
              let data = try? read(file.path, settings: true),
              let box = try? JSONDecoder().decode(Settings.self, from: data),
              hash(Data(box.terms.utf8)) == box.digest else { return nil }
        return box
    }

    public static func load(project: String, home: URL = FileManager.default.homeDirectoryForCurrentUser, matching digest: String? = nil) -> Self? {
        guard let box = savedSettings(project: project, home: home),
              digest == nil || box.digest == digest,
              let terms = try? JSONDecoder().decode(Terms.self, from: Data(box.terms.utf8)),
              terms.project == project,
              let current = try? Self(project: project, files: terms.routes.map { URL(fileURLWithPath: project + "/" + $0.file) }, home: home),
              current.digest == box.digest else { return nil }
        return current
    }

    public static func revoke(project: String, digest: String, home: URL = FileManager.default.homeDirectoryForCurrentUser) throws {
        let file = try settingsFile(project: project, home: home, create: false)
        guard savedDigest(project: project, home: home) == digest else { throw Problem.changed }
        try FileManager.default.removeItem(at: file)
    }
}

extension CanvasStaticCapture {
    public static let contentRules = #"[{"trigger":{"url-filter":"^[hfw]"},"action":{"type":"block"}}]"#

    public static func permitsNavigation(_ url: URL?, mainFrame: Bool) -> Bool {
        mainFrame && url?.absoluteString == "about:blank"
    }
}
