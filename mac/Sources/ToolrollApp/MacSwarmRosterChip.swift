import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct MacSwarmRosterChip: View {
    @Bindable var store: WorkbenchStore
    @Binding var roster: SwarmRoster
    @State private var isOpen = false

    private var defaultLeadName: String? {
        let name = store.leadChat.leadName.trimmingCharacters(in: .whitespacesAndNewlines)
        return name.isEmpty ? nil : name
    }

    private var defaultWorkerName: String? {
        store.modelsRead.roles.first(where: { $0.key == "build" })?.selectedName
    }

    private var defaultReviewerName: String? {
        store.modelsRead.roles.first(where: { $0.key == "review" })?.selectedName
    }

    private var defaultLeadProvider: String? {
        store.modelsRead.roles.first(where: { $0.key == "lead" })?.providerID
    }

    private var defaultWorkerProvider: String? {
        store.modelsRead.roles.first(where: { $0.key == "build" })?.providerID
    }

    private var defaultReviewerProvider: String? {
        store.modelsRead.roles.first(where: { $0.key == "review" })?.providerID
    }

    private var availableChoices: [SwarmModelChoice] {
        var out: [SwarmModelChoice] = []
        var seen = Set<String>()
        for provider in AgentChatProvider.allCases {
            for option in store.directChatModels(for: provider) {
                let choice = SwarmModelChoice(
                    provider: provider.rawValue,
                    providerLabel: provider.displayName,
                    model: option.modelId,
                    title: option.label
                )
                if seen.insert(choice.id).inserted {
                    out.append(choice)
                }
            }
        }
        return out
    }

    var body: some View {
        let providers = roster.distinctProviders(
            defaultLead: defaultLeadProvider,
            defaultWorker: defaultWorkerProvider,
            defaultReviewer: defaultReviewerProvider
        )
        let title = roster.chipTitle(
            defaultLead: defaultLeadName,
            defaultWorker: defaultWorkerName,
            defaultReviewer: defaultReviewerName
        )

        Button {
            isOpen.toggle()
        } label: {
            HStack(spacing: 5) {
                if !providers.isEmpty {
                    HStack(spacing: -4) {
                        ForEach(providers, id: \.self) { provider in
                            ProviderBrandGlyph(provider: provider, size: 16)
                        }
                    }
                } else {
                    Image(systemName: "person.3")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Text(title)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Image(systemName: "chevron.down")
                    .font(.system(size: 7.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 9)
            .frame(height: 26)
            .background(
                (isOpen || roster.isCustomized) ? ToolrollPalette.raised : Color.clear,
                in: Capsule()
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .accessibilityLabel("Swarm roster: \(title)")
        .popover(isPresented: $isOpen, attachmentAnchor: .rect(.bounds), arrowEdge: .bottom) {
            SwarmRosterPanel(
                roster: $roster,
                choices: availableChoices,
                defaultLead: defaultLeadName,
                defaultWorker: defaultWorkerName,
                defaultReviewer: defaultReviewerName,
                onClose: { isOpen = false }
            )
        }
    }
}
