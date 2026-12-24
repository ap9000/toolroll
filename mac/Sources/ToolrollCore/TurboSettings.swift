import Foundation
import struct ToolrollShared.TurboReleases

public struct TurboSettings: Decodable, Equatable, Sendable {
    public struct Scope: Decodable, Equatable, Sendable, Identifiable {
        public let id: String
        public let label: String
        public let enabled: Bool
    }

    public let enabled: Bool
    public let version: Int
    public let canChange: Bool
    public let pausedBy: String?
    public let scopes: [Scope]
    public let releases: TurboReleases?
    public var selection: Set<String> { Set(scopes.filter(\.enabled).map(\.id)) }

    static func parse(_ html: String, repo: String) -> TurboSettings? {
        struct Workspace: Decodable {
            struct Page: Decodable {
                struct Project: Decodable {
                    let repo: String
                    let turbo: TurboSettings
                }
                let kind: String
                let view: Project
            }
            let view: Page
        }
        guard let tag = html.range(of: #"<script type="application/json" id="standing-orders-workspace-data""#),
              let start = html[tag.upperBound...].firstIndex(of: ">"),
              let end = html[start...].range(of: "</script>"),
              let page = try? JSONDecoder().decode(Workspace.self, from: Data(html[html.index(after: start)..<end.lowerBound].utf8)).view,
              page.kind == "settings-project", page.view.repo == repo else { return nil }
        return page.view.turbo
    }

    public func needsPassword(enabled: Bool, selection: Set<String>) -> Bool {
        enabled != self.enabled || !selection.isSubset(of: self.selection)
    }
}

extension ToolrollClient {
    public func setTurboReleases(_ snapshot: ProjectSettingsSnapshot, enabled: Bool, password: String) async throws -> String {
        guard case .localSession(let local) = transport, local.authMethod != .localOwnerProver,
              let settings = snapshot.turbo, settings.enabled, let releases = settings.releases,
              releases.canChange, releases.enabled != enabled else {
            throw ToolrollClientError.refused("Open project settings in your browser to change automatic releases.")
        }
        var fields = [("repo", snapshot.repoPath), ("action", "releases"), ("value", enabled ? "on" : "off"),
                      ("version", String(settings.version))]
        if enabled {
            guard !password.isEmpty else { throw ToolrollClientError.refused("Enter your Toolroll password to turn on automatic releases.") }
            fields.append(("password", password))
        }
        return try await sendFormAct(path: "/settings/project/turbo", fields: fields, defaultDone: "Saved.")
    }

    public func setProjectTurbo(_ snapshot: ProjectSettingsSnapshot, enabled: Bool, selection: Set<String>, password: String) async throws -> String {
        guard case .localSession(let local) = transport, local.authMethod != .localOwnerProver,
              let settings = snapshot.turbo, settings.canChange,
              selection.isSubset(of: Set(settings.scopes.map(\.id))) else {
            throw ToolrollClientError.refused("Open project settings in your browser to change Turbo mode.")
        }
        let action = enabled ? (settings.enabled ? "scopes" : "on") : "off"
        var fields = [("repo", snapshot.repoPath), ("action", action), ("version", String(settings.version))]
        if enabled {
            fields += settings.scopes.filter { selection.contains($0.id) }.map { ("scope", $0.id) }
        }
        if settings.needsPassword(enabled: enabled, selection: selection) {
            guard !password.isEmpty else { throw ToolrollClientError.refused("Enter your Toolroll password to change Turbo mode.") }
            fields.append(("password", password))
        }
        return try await sendFormAct(path: "/settings/project/turbo", fields: fields, defaultDone: "Saved.")
    }
}
