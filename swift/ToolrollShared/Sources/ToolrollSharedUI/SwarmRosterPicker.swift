import SwiftUI
import ToolrollShared

public struct SwarmModelChoice: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let provider: String
    public let providerLabel: String
    public let model: String
    public let title: String

    public init(provider: String, providerLabel: String, model: String, title: String) {
        self.id = "\(provider)::\(model)"
        self.provider = provider
        self.providerLabel = providerLabel
        self.model = model
        self.title = title
    }

    public var shortLabel: String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return model }
        return trimmed
    }
}

public struct SwarmRoleSlot: Identifiable, Equatable, Sendable {
    public enum Kind: String, CaseIterable, Sendable {
        case coordinator
        case workers
        case reviewer

        public var title: String {
            switch self {
            case .coordinator: return "Lead / Coordinator"
            case .workers: return "Workers"
            case .reviewer: return "Reviewer"
            }
        }

        public var subtitle: String {
            switch self {
            case .coordinator: return "Plans, delegates, and synthesizes"
            case .workers: return "Parallel build or research agents"
            case .reviewer: return "Verifies checks, diffs, and edge cases"
            }
        }

        public var symbol: String {
            switch self {
            case .coordinator: return "sparkles"
            case .workers: return "person.3"
            case .reviewer: return "checkmark.shield"
            }
        }
    }

    public let kind: Kind
    public var choice: SwarmModelChoice?
    public var count: Int

    public var id: String { kind.rawValue }

    public init(kind: Kind, choice: SwarmModelChoice? = nil, count: Int = 1) {
        self.kind = kind
        self.choice = choice
        self.count = max(1, count)
    }
}

public struct SwarmRoster: Equatable, Sendable {
    public static let workerCountOptions: [Int] = [1, 2, 3, 5, 10, 20]

    public var coordinator: SwarmModelChoice?
    public var workers: SwarmModelChoice?
    public var workerCount: Int
    public var reviewer: SwarmModelChoice?

    public init(
        coordinator: SwarmModelChoice? = nil,
        workers: SwarmModelChoice? = nil,
        workerCount: Int = 3,
        reviewer: SwarmModelChoice? = nil
    ) {
        self.coordinator = coordinator
        self.workers = workers
        self.workerCount = max(1, workerCount)
        self.reviewer = reviewer
    }

    public var isCustomized: Bool {
        coordinator != nil || workers != nil || reviewer != nil || workerCount != 3
    }

    public var slots: [SwarmRoleSlot] {
        [
            SwarmRoleSlot(kind: .coordinator, choice: coordinator, count: 1),
            SwarmRoleSlot(kind: .workers, choice: workers, count: workerCount),
            SwarmRoleSlot(kind: .reviewer, choice: reviewer, count: 1),
        ]
    }

    public func chipTitle(defaultLead: String?, defaultWorker: String?, defaultReviewer: String?) -> String {
        let workerName = shortName(workers?.shortLabel ?? defaultWorker)
        let leadName = shortName(coordinator?.shortLabel ?? defaultLead)
        let reviewName = shortName(reviewer?.shortLabel ?? defaultReviewer)
        var parts: [String] = []
        if let workerName {
            parts.append(workerCount > 1 ? "\(workerCount)× \(workerName)" : workerName)
        }
        if let leadName, leadName != workerName {
            parts.append(leadName)
        }
        if let reviewName, reviewName != workerName, reviewName != leadName, parts.count < 2 {
            parts.append(reviewName)
        }
        if parts.isEmpty {
            return workerCount > 1 ? "Swarm · \(workerCount)×" : "Swarm roles"
        }
        return parts.joined(separator: " · ")
    }

    public func distinctProviders(defaultLead: String?, defaultWorker: String?, defaultReviewer: String?) -> [String] {
        let raw = [
            coordinator?.provider ?? defaultLead,
            workers?.provider ?? defaultWorker,
            reviewer?.provider ?? defaultReviewer,
        ].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        var seen: [String] = []
        for item in raw where !seen.contains(item) {
            seen.append(item)
        }
        return Array(seen.prefix(3))
    }

    public func promptDirective() -> String? {
        guard isCustomized else { return nil }
        var parts: [String] = []
        if let coordinator {
            parts.append("Lead/Coordinator: \(coordinator.provider)/\(coordinator.model)")
        }
        if let workers {
            let prefix = workerCount > 1 ? "\(workerCount)x " : ""
            parts.append("Workers: \(prefix)\(workers.provider)/\(workers.model)")
        } else if workerCount != 3 {
            parts.append("Workers: \(workerCount) parallel agents")
        }
        if let reviewer {
            parts.append("Reviewer: \(reviewer.provider)/\(reviewer.model)")
        }
        guard !parts.isEmpty else { return nil }
        return "[Swarm roster — \(parts.joined(separator: "; "))]"
    }

    private func shortName(_ label: String?) -> String? {
        guard let label else { return nil }
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let slash = trimmed.lastIndex(of: "/") {
            let tail = String(trimmed[trimmed.index(after: slash)...])
            if !tail.isEmpty { return tail }
        }
        return trimmed
    }
}

public struct SwarmRosterPanel: View {
    @Binding public var roster: SwarmRoster
    public let choices: [SwarmModelChoice]
    public let defaultLead: String?
    public let defaultWorker: String?
    public let defaultReviewer: String?
    public let onClose: () -> Void
    @Environment(\.toolrollThemeColors) private var colors

    public init(
        roster: Binding<SwarmRoster>,
        choices: [SwarmModelChoice],
        defaultLead: String? = nil,
        defaultWorker: String? = nil,
        defaultReviewer: String? = nil,
        onClose: @escaping () -> Void
    ) {
        self._roster = roster
        self.choices = choices
        self.defaultLead = defaultLead
        self.defaultWorker = defaultWorker
        self.defaultReviewer = defaultReviewer
        self.onClose = onClose
    }

    private var groupedChoices: [(providerLabel: String, items: [SwarmModelChoice])] {
        var order: [String] = []
        var map: [String: [SwarmModelChoice]] = [:]
        for choice in choices {
            let key = choice.providerLabel.isEmpty ? choice.provider.capitalized : choice.providerLabel
            if map[key] == nil { order.append(key) }
            map[key, default: []].append(choice)
        }
        return order.map { ($0, map[$0] ?? []) }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Swarm roster")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(DesignTokens.textPrimary)
                    Text("Assign different models per role and parallel worker count.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(DesignTokens.textSecondary)
                }
                Spacer(minLength: 8)
                if roster.isCustomized {
                    Button("Reset") {
                        roster = SwarmRoster()
                    }
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(DesignTokens.textSecondary)
                    .buttonStyle(.plain)
                }
                Button("Done", action: onClose)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(colors.tint)
                    .buttonStyle(.plain)
            }

            Divider().opacity(0.55)

            roleRow(
                kind: .coordinator,
                selection: $roster.coordinator,
                fallbackLabel: defaultLead ?? "Default Lead"
            )

            VStack(alignment: .leading, spacing: 6) {
                roleRow(
                    kind: .workers,
                    selection: $roster.workers,
                    fallbackLabel: defaultWorker ?? "Default Worker"
                )
                HStack(spacing: 5) {
                    Text("Agents")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(DesignTokens.textSecondary)
                    Spacer(minLength: 6)
                    ForEach(SwarmRoster.workerCountOptions, id: \.self) { count in
                        let selected = roster.workerCount == count
                        Button {
                            roster.workerCount = count
                        } label: {
                            Text("\(count)×")
                                .font(.system(size: 11, weight: selected ? .semibold : .medium).monospacedDigit())
                                .foregroundStyle(selected ? DesignTokens.tintOnAction : DesignTokens.textPrimary)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(
                                    selected ? colors.tint : colors.surfaceField,
                                    in: Capsule()
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.leading, 22)
            }

            roleRow(
                kind: .reviewer,
                selection: $roster.reviewer,
                fallbackLabel: defaultReviewer ?? "Default Reviewer"
            )
        }
        .padding(14)
        #if os(macOS)
        .frame(width: 356)
        #endif
    }

    private func roleRow(
        kind: SwarmRoleSlot.Kind,
        selection: Binding<SwarmModelChoice?>,
        fallbackLabel: String
    ) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Image(systemName: kind.symbol)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(DesignTokens.textSecondary)
                .frame(width: 16)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 1) {
                Text(kind.title)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(DesignTokens.textPrimary)
                Text(kind.subtitle)
                    .font(.system(size: 10.5))
                    .foregroundStyle(DesignTokens.textSecondary)
                    .lineLimit(1)
            }

            Spacer(minLength: 8)

            Menu {
                Button {
                    selection.wrappedValue = nil
                } label: {
                    if selection.wrappedValue == nil {
                        Label("Default (\(fallbackLabel))", systemImage: "checkmark")
                    } else {
                        Text("Default (\(fallbackLabel))")
                    }
                }
                Divider()
                ForEach(groupedChoices, id: \.providerLabel) { group in
                    Section(group.providerLabel) {
                        ForEach(group.items) { item in
                            Button {
                                selection.wrappedValue = item
                            } label: {
                                if selection.wrappedValue == item {
                                    Label(item.shortLabel, systemImage: "checkmark")
                                } else {
                                    Text(item.shortLabel)
                                }
                            }
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(selection.wrappedValue?.shortLabel ?? fallbackLabel)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(DesignTokens.textPrimary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Image(systemName: "chevron.up.chevron.down")
                        .font(.system(size: 8.5, weight: .semibold))
                        .foregroundStyle(DesignTokens.textSecondary)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .frame(maxWidth: 155, alignment: .trailing)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            }
            .menuStyle(.borderlessButton)
            .fixedSize()
        }
    }
}
