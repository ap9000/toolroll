import Foundation

public struct CanvasServerCapture: Sendable {
    private struct Terms: Codable {
        let schema: String
        let project: String
        let folder: String
        let command: String
        let argv: [String]
        let script: String
        let port: Int
        let routes: [String]
        let surface: String
        let viewports: [String]
    }

    public enum Problem: LocalizedError {
        case project, command, entry, port, routes
        public var errorDescription: String? {
            switch self {
            case .project: "Choose a folder inside this project without symbolic links."
            case .command: "Use node server.js or npm run dev, preview or start with a single Node command. Shell commands and quoted arguments aren’t supported."
            case .entry: "Install the project’s dependencies or choose a Node script inside the project."
            case .port: "Use a port from 1024 to 65535 other than the Toolroll console port."
            case .routes: "Enter up to 10 distinct paths like / or /work, separated by commas."
            }
        }
    }

    private let terms: Terms
    private let encoded: String
    private let home: URL
    private let consolePort: Int
    public let digest: String
    public var project: String { terms.project }
    public var folder: String { terms.folder }
    public var relativeFolder: String { folder == project ? "." : String(folder.dropFirst(project.count + 1)) }
    public var command: String { terms.command }
    public var script: String { terms.script }
    public var launch: String { "node " + terms.argv.joined(separator: " ") }
    public var port: Int { terms.port }
    public var routes: [String] { terms.routes }

    public init(project: String, folder: String, command: String, port: Int, routes: [String], consolePort: Int,
                home: URL = FileManager.default.homeDirectoryForCurrentUser) throws {
        let parts = folder == "." ? [] : folder.components(separatedBy: "/")
        let cwd = folder == "." ? project : project + "/" + folder
        guard project.hasPrefix("/"), project != "/", parts.count <= 8, !folder.contains(".."),
              parts.allSatisfy({ $0.range(of: #"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\z"#, options: .regularExpression) != nil }),
              CanvasStaticCapture.canonical(cwd) == cwd,
              (try? URL(fileURLWithPath: cwd).resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else { throw Problem.project }
        guard (1024...65535).contains(port), consolePort > 0, port != consolePort else { throw Problem.port }
        var slugs = Set<String>()
        guard (1...10).contains(routes.count), routes.allSatisfy({ path in
            path.count <= 100 && path.range(of: #"^/(?:[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*)?\z"#, options: .regularExpression) != nil &&
                slugs.insert(CanvasArtboard(route: path, path: path, x: 0, y: 0, width: 1, height: 1).slug).inserted
        }) else { throw Problem.routes }

        var script = ""
        if ["npm run dev", "npm run preview", "npm run start"].contains(command) {
            guard let bytes = try? CanvasStaticCapture.read(cwd + "/package.json"),
                  let pkg = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
                  let scripts = pkg["scripts"] as? [String: Any],
                  let value = scripts[String(command.dropFirst(8))] as? String, !value.isEmpty else { throw Problem.command }
            script = value
        } else if !command.hasPrefix("node ") { throw Problem.command }
        let words = script.isEmpty ? command : script
        guard words.count <= 500,
              words.range(of: #"^[A-Za-z0-9][A-Za-z0-9_-]*(?: [A-Za-z0-9_./:=@,-]+)*\z"#, options: .regularExpression) != nil
        else { throw Problem.command }
        var argv = words.components(separatedBy: " ")
        let tool = argv.removeFirst()
        if tool == "node" {
            guard let entry = argv.first, !entry.contains(".."),
                  entry.range(of: #"^[A-Za-z0-9_][A-Za-z0-9_./-]*\.[cm]?js\z"#, options: .regularExpression) != nil
            else { throw Problem.command }
        } else {
            argv.insert("node_modules/.bin/" + tool, at: 0)
        }
        guard let entry = CanvasStaticCapture.canonical(cwd + "/" + argv[0]),
              entry.hasPrefix(project + "/"),
              entry.rangeOfCharacter(from: .controlCharacters) == nil,
              (try? URL(fileURLWithPath: entry).resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
        else { throw Problem.entry }
        argv[0] = entry
        if words == "vite" {
            argv += ["--host", "127.0.0.1", "--port", String(port), "--strictPort"]
        }
        terms = Terms(schema: "toolroll.canvas-server/v1", project: project, folder: cwd, command: command, argv: argv, script: script,
                      port: port, routes: routes, surface: "web", viewports: ["1440x900", "390x844"])
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let data = try encoder.encode(terms)
        digest = CanvasStaticCapture.hash(data)
        encoded = String(decoding: data, as: UTF8.self)
        self.home = home
        self.consolePort = consolePort
    }

    public func approve() throws {
        let current = try Self(project: project, folder: relativeFolder, command: command, port: port, routes: routes,
                               consolePort: consolePort, home: home)
        guard current.digest == digest else { throw CanvasStaticCapture.Problem.changed }
        try CanvasStaticCapture.save(project: project, home: home, digest: digest, terms: encoded)
    }

    public static func load(project: String, consolePort: Int, home: URL = FileManager.default.homeDirectoryForCurrentUser) -> Self? {
        guard let box = CanvasStaticCapture.savedSettings(project: project, home: home),
              let value = try? JSONDecoder().decode(Terms.self, from: Data(box.terms.utf8)),
              value.project == project else { return nil }
        let relative = value.folder == project ? "." : String(value.folder.dropFirst(project.count + 1))
        guard let target = try? Self(project: project, folder: relative, command: value.command, port: value.port,
                                     routes: value.routes, consolePort: consolePort, home: home),
              target.digest == box.digest else { return nil }
        return target
    }
}
