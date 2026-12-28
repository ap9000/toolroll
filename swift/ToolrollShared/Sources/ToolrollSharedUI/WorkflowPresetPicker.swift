import SwiftUI
import ToolrollShared

/// Reusable customizable task workflow preset picker for Mac and iPhone.
/// Lets users choose a single task or a modular workflow preset (New Feature, Bug Fix, Refactor),
/// preview its ordered step pipeline, and open WorkflowEditor to customize steps or models.
public struct WorkflowPresetPicker: View {
    public let presets: [WorkflowPresetSummary]
    @Binding public var selectedPresetId: String?
    public var onCustomize: ((WorkflowPresetSummary) -> Void)?

    @Environment(\.toolrollThemeColors) private var colors

    public init(
        presets: [WorkflowPresetSummary] = WorkflowPresetSummary.builtInPresets,
        selectedPresetId: Binding<String?>,
        onCustomize: ((WorkflowPresetSummary) -> Void)? = nil
    ) {
        self.presets = presets
        _selectedPresetId = selectedPresetId
        self.onCustomize = onCustomize
    }

    private var activePreset: WorkflowPresetSummary? {
        guard let selectedPresetId else { return nil }
        return presets.first { $0.id == selectedPresetId }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            HStack(alignment: .firstTextBaseline) {
                Text("Workflow")
                    .font(DesignTokens.typeFootnote.weight(.medium))
                    .foregroundStyle(DesignTokens.textSecondary)
                Spacer(minLength: 0)
                if let preset = activePreset, let onCustomize {
                    Button("Customize steps…") { onCustomize(preset) }
                        .buttonStyle(.plain)
                        .font(DesignTokens.typeFootnote.weight(.medium))
                        .foregroundStyle(DesignTokens.tintAction)
                        .accessibilityIdentifier("preset.customize")
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: DesignTokens.spaceSm) {
                    presetChip(id: nil, title: "Single task", symbol: "bolt")
                    ForEach(presets) { preset in
                        presetChip(id: preset.id, title: preset.name, symbol: preset.symbol)
                    }
                }
            }

            if let preset = activePreset {
                VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                    Text(verbatim: preset.tagline)
                        .font(DesignTokens.typeFootnote)
                        .foregroundStyle(DesignTokens.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)

                    WrappingPipelineLayout(spacing: 6) {
                        ForEach(Array(preset.steps.enumerated()), id: \.element.id) { index, step in
                            HStack(spacing: 4) {
                                Image(systemName: step.symbol)
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(step.kind == "skill" ? DesignTokens.tintAction : DesignTokens.textSecondary)
                                    .accessibilityHidden(true)
                                Text(verbatim: step.title)
                                    .font(DesignTokens.typeCaption.weight(.medium))
                                    .foregroundStyle(DesignTokens.textPrimary)
                                if index < preset.steps.count - 1 {
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 8, weight: .semibold))
                                        .foregroundStyle(DesignTokens.textTertiary)
                                        .padding(.leading, 2)
                                        .accessibilityHidden(true)
                                }
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 5)
                            .background(colors.surfaceCell, in: Capsule())
                        }
                    }
                }
                .padding(DesignTokens.spaceMd)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.radiusGroup, style: .continuous))
                .accessibilityIdentifier("preset.pipeline.\(preset.id)")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("workflow.presetPicker")
    }

    private func presetChip(id: String?, title: String, symbol: String) -> some View {
        let selected = selectedPresetId == id
        return Button {
            selectedPresetId = id
        } label: {
            HStack(spacing: 5) {
                Image(systemName: symbol)
                    .font(.system(size: 11, weight: .semibold))
                    .accessibilityHidden(true)
                Text(verbatim: title)
                    .font(DesignTokens.typeFootnote.weight(selected ? .semibold : .medium))
            }
            .foregroundStyle(selected ? DesignTokens.statusOnFill : DesignTokens.textPrimary)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            #if os(iOS)
            .frame(minHeight: 36)
            #else
            .frame(minHeight: 28)
            #endif
            .background(selected ? DesignTokens.tintAction : colors.surfaceField, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("preset.chip.\(id ?? "single")")
    }
}

/// Public host for rendering `WorkflowEditor` directly on a preset or workflow edit payload.
public struct WorkflowPresetEditorView: View {
    public let source: WorkflowEdit
    public let initialSelectedStepId: String?
    public let close: () -> Void
    public let onSave: ((WorkflowEdit.Draft) -> Void)?

    public init(
        source: WorkflowEdit,
        initialSelectedStepId: String? = nil,
        close: @escaping () -> Void = {},
        onSave: ((WorkflowEdit.Draft) -> Void)? = nil
    ) {
        self.source = source
        self.initialSelectedStepId = initialSelectedStepId
        self.close = close
        self.onSave = onSave
    }

    public var body: some View {
        WorkflowEditor(
            source: source,
            offline: false,
            reload: nil,
            preview: { input in WorkflowEdit.exampleReview(input, draft: input.edit ?? source.draft) },
            confirm: { input, _ in WorkflowResult.example(input) },
            save: { input in
                if let draft = input.edit { onSave?(draft) }
                return WorkflowResult.example(input)
            },
            say: nil,
            onMac: nil,
            start: nil,
            initialSelected: initialSelectedStepId,
            close: close,
            completed: { _ in close() }
        )
    }
}

/// Clean wrapping flow layout so all 6 preset steps remain visible without horizontal clipping.
private struct WrappingPipelineLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var totalWidth: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            rowHeight = max(rowHeight, size.height)
            x += size.width + spacing
            totalWidth = max(totalWidth, x - spacing)
        }
        return CGSize(width: min(totalWidth, maxWidth), height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0
        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            rowHeight = max(rowHeight, size.height)
            x += size.width + spacing
        }
    }
}
