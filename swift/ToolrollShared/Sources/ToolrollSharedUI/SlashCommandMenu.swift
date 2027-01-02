import SwiftUI
import ToolrollShared

public struct SlashCommandItem: Identifiable, Equatable, Hashable, Sendable {
    public enum Kind: String, Equatable, Hashable, Sendable {
        case builtin
        case skill
        case provider
        case terminal
        case workspace
    }

    public let name: String
    public let usage: String
    public let description: String
    public let kind: Kind
    public let opensInTerminal: Bool
    public let argsHint: String?

    public var id: String { "\(kind.rawValue):\(name)" }

    public init(
        name: String,
        usage: String? = nil,
        description: String,
        kind: Kind = .builtin,
        opensInTerminal: Bool = false,
        argsHint: String? = nil
    ) {
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            .replacingOccurrences(of: "^/+", with: "", options: .regularExpression)
        self.name = clean
        self.usage = usage ?? (argsHint.map { "/\(clean) \($0)" } ?? "/\(clean)")
        self.description = description
        self.kind = kind
        self.opensInTerminal = opensInTerminal
        self.argsHint = argsHint
    }

    public var insertsSpace: Bool {
        if opensInTerminal || kind == .workspace { return false }
        return argsHint != nil
    }

    public var symbol: String {
        switch name {
        case "swarm": return "person.3"
        case "goal": return "flag"
        case "loop": return "repeat"
        case "compact": return "arrow.triangle.2.circlepath"
        case "model": return "cpu"
        case "effort": return "gauge.with.dots.needle.67percent"
        case "secret": return "key"
        case "usage": return "chart.bar"
        case "config": return "slider.horizontal.3"
        case "permissions": return "lock.shield"
        case "terminal": return "terminal"
        case "canvas": return "square.grid.2x2"
        case "agents": return "cpu"
        case "settings": return "gearshape"
        case "workflow": return "list.bullet.indent"
        case "task": return "checkmark.circle"
        case "chat", "thread": return "bubble.left.and.text.bubble.right"
        case "ship": return "arrow.up.circle"
        case "new": return "plus.circle"
        default:
            switch kind {
            case .skill: return "sparkles"
            case .provider: return "command"
            case .terminal: return "terminal"
            case .workspace: return "macwindow"
            case .builtin: return "chevron.right"
            }
        }
    }

    public var badge: String? {
        switch kind {
        case .skill: return "Skill"
        case .provider: return "Agent"
        case .terminal: return "Terminal"
        case .workspace: return "App"
        case .builtin: return nil
        }
    }

    public static func query(in text: String) -> String? {
        guard text.first == "/" else { return nil }
        let rest = text.dropFirst()
        if rest.contains(where: { $0.isWhitespace || $0 == "/" }) { return nil }
        return String(rest)
    }

    public static func filter(_ catalog: [SlashCommandItem], query: String) -> [SlashCommandItem] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return catalog }
        var prefix: [SlashCommandItem] = []
        var contains: [SlashCommandItem] = []
        for item in catalog {
            if item.name.hasPrefix(q) {
                prefix.append(item)
            } else if item.name.contains(q) || item.description.lowercased().contains(q) {
                contains.append(item)
            }
        }
        return prefix + contains
    }

    public static func from(directChat commands: [DirectChatSlashCommand]) -> [SlashCommandItem] {
        commands.compactMap { cmd in
            let clean = cmd.name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !clean.isEmpty else { return nil }
            let kind = Kind(rawValue: cmd.kind) ?? .builtin
            return SlashCommandItem(
                name: clean,
                usage: cmd.usage,
                description: cmd.description,
                kind: kind,
                opensInTerminal: cmd.opensInTerminal == true || kind == .terminal,
                argsHint: cmd.argsHint
            )
        }
    }

    public static let directChatFallback: [SlashCommandItem] = [
        SlashCommandItem(name: "compact", description: "Compact this chat into a fresh session with a brief handoff", kind: .builtin, argsHint: "[note]"),
        SlashCommandItem(name: "model", description: "Show or switch the model for this chat", kind: .builtin, argsHint: "[model-id]"),
        SlashCommandItem(name: "effort", description: "Show or set reasoning effort for this chat", kind: .builtin, argsHint: "[low|medium|high|xhigh|max]"),
        SlashCommandItem(name: "secret", description: "Give the agent a key or password without putting it in chat", kind: .builtin, argsHint: "[name]"),
        SlashCommandItem(name: "swarm", description: "Propose 2 to 20 tasks with a shared brief", kind: .builtin, argsHint: "<brief> | <item> | <item>"),
        SlashCommandItem(name: "goal", description: "Propose a task with a plan", kind: .builtin, argsHint: "<objective>"),
        SlashCommandItem(name: "loop", description: "Propose a recurring flow", kind: .builtin, argsHint: "<schedule> | <prompt>"),
        SlashCommandItem(name: "usage", description: "Inspect live provider usage limits in the terminal", kind: .terminal, opensInTerminal: true),
        SlashCommandItem(name: "config", description: "Edit interactive CLI settings in the terminal", kind: .terminal, opensInTerminal: true),
        SlashCommandItem(name: "permissions", description: "Manage CLI tool permissions in the terminal", kind: .terminal, opensInTerminal: true),
    ]

    public static let directChatWorkspaceExtras: [SlashCommandItem] = [
        SlashCommandItem(name: "terminal", description: "Switch to the live terminal for this chat", kind: .workspace, opensInTerminal: true),
        SlashCommandItem(name: "ship", description: "Review and ship changes from this chat", kind: .workspace),
    ]

    public static func homeCommands(includeWorkspace: Bool) -> [SlashCommandItem] {
        var items: [SlashCommandItem] = [
            SlashCommandItem(name: "swarm", description: "Start a multi-agent swarm on a shared brief", kind: .builtin, argsHint: "<brief>"),
            SlashCommandItem(name: "goal", description: "Create a task with a drafted plan first", kind: .builtin, argsHint: "<objective>"),
            SlashCommandItem(name: "workflow", description: "Run a saved project workflow", kind: .builtin, argsHint: "[prompt]"),
            SlashCommandItem(name: "task", description: "Start a task in a separate copy", kind: .builtin, argsHint: "<description>"),
        ]
        if includeWorkspace {
            items.append(contentsOf: [
                SlashCommandItem(name: "chat", description: "Start a direct chat thread in this project", kind: .builtin, argsHint: "[prompt]"),
                SlashCommandItem(name: "terminal", description: "Open the terminal drawer in this project", kind: .workspace, opensInTerminal: true),
                SlashCommandItem(name: "canvas", description: "Open Visual Canvas", kind: .workspace),
                SlashCommandItem(name: "agents", description: "View live and installed agents", kind: .workspace),
                SlashCommandItem(name: "settings", description: "Open Toolroll settings", kind: .workspace),
                SlashCommandItem(name: "new", description: "Open the New Task sheet", kind: .workspace),
            ])
        }
        return items
    }
}

public struct SlashCommandMenu: View {
    let items: [SlashCommandItem]
    let selectedIndex: Int
    let onSelect: (SlashCommandItem) -> Void
    let onDismiss: (() -> Void)?

    @State private var hoveredID: String?
    @Environment(\.toolrollInterface) private var interface
    @Environment(\.accessibilityReduceTransparency) private var reduced
    @Environment(\.toolrollThemeColors) private var colors

    public init(
        items: [SlashCommandItem],
        selectedIndex: Int = 0,
        onSelect: @escaping (SlashCommandItem) -> Void,
        onDismiss: (() -> Void)? = nil
    ) {
        self.items = items
        self.selectedIndex = selectedIndex
        self.onSelect = onSelect
        self.onDismiss = onDismiss
    }

    public var body: some View {
        let clamped = items.isEmpty ? 0 : max(0, min(selectedIndex, items.count - 1))
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text("Commands")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(DesignTokens.textSecondary)
                Spacer(minLength: 8)
                #if os(macOS)
                Text("↑↓ · ↵ · esc")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(DesignTokens.textSecondary.opacity(0.75))
                #else
                if let onDismiss {
                    Button(action: onDismiss) {
                        Image(systemName: "xmark")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(DesignTokens.textSecondary)
                            .frame(width: 24, height: 24)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Dismiss commands")
                }
                #endif
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)

            Divider().overlay(DesignTokens.separator.opacity(0.6))

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                            rowView(item, selected: index == clamped, highlighted: index == clamped || hoveredID == item.id)
                                .id(item.id)
                                .accessibilityIdentifier("slash.option.\(item.name)")
                                #if os(macOS)
                                .onHover { inside in
                                    hoveredID = inside ? item.id : (hoveredID == item.id ? nil : hoveredID)
                                }
                                #endif
                        }
                    }
                    .padding(6)
                }
                .frame(maxHeight: 236)
                .onChange(of: clamped) { _, next in
                    guard items.indices.contains(next) else { return }
                    proxy.scrollTo(items[next].id, anchor: .center)
                }
            }
        }
        .background {
            let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
            if interface == .classic || reduced {
                shape.fill(colors.surfaceCell)
            } else if #available(iOS 26, macOS 26, *) {
                Color.clear.glassEffect(.regular, in: shape)
            } else {
                shape.fill(.regularMaterial)
            }
        }
        .shadow(color: Color.black.opacity(0.22), radius: 16, x: 0, y: 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("slash.menu")
    }

    private func rowView(_ item: SlashCommandItem, selected: Bool, highlighted: Bool) -> some View {
        let iconColor = selected ? colors.tint : DesignTokens.textSecondary
        let iconFill = selected ? colors.tint.opacity(0.14) : colors.surfaceField.opacity(0.8)
        let rowFill = highlighted ? colors.tint.opacity(0.1) : Color.clear

        return Button {
            onSelect(item)
        } label: {
            HStack(spacing: 10) {
                Image(systemName: item.symbol)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(iconColor)
                    .frame(width: 22, height: 22)
                    .background(iconFill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 1.5) {
                    HStack(spacing: 6) {
                        Text("/\(item.name)")
                            .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(DesignTokens.textPrimary)
                            .lineLimit(1)
                        if let hint = item.argsHint, !hint.isEmpty {
                            Text(hint)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(DesignTokens.textSecondary.opacity(0.8))
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                    if !item.description.isEmpty {
                        Text(item.description)
                            .font(.system(size: 11.5))
                            .foregroundStyle(DesignTokens.textSecondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                }

                Spacer(minLength: 8)

                if let badge = item.badge {
                    Text(badge)
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(DesignTokens.textSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(colors.surfaceField, in: Capsule())
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(rowFill, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
