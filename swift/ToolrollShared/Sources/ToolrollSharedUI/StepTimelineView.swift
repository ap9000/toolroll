import SwiftUI
import ToolrollShared

public struct TaskStepsDisclosureRow: View {
    private let group: TaskChatSteps
    private let compactTouch: Bool
    @State private var isExpanded: Bool
    @State private var expandedRawSteps = Set<String>()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    #if os(macOS)
    @Environment(\.toolrollThemeColors) private var themeColors
    @Environment(\.toolrollThemedSurfaces) private var themed
    @Environment(\.toolrollSecondary) private var themeSecondary
    #endif

    public init(
        group: TaskChatSteps,
        compactTouch: Bool = false,
        initiallyExpanded: Bool = false
    ) {
        self.group = group
        self.compactTouch = compactTouch
        self._isExpanded = State(initialValue: initiallyExpanded)
    }

    public var body: some View {
        let presented = group.presented(now: .distantPast)
        let singleSimple = presented.items.count == 1
            && presented.sharedWhy == nil
            && presented.items[0].why == nil
            && presented.items[0].rawCommand == nil
            && presented.items[0].files.count <= 1
            && presented.items[0].kind != .delegate

        VStack(alignment: .leading, spacing: 6) {
            if singleSimple, let only = presented.items.first {
                stepRow(only, isStandalone: true)
                    .frame(minHeight: compactTouch ? DesignTokens.targetTouch : DesignTokens.targetDesktop)
            } else {
                headerButton(presented)
                if isExpanded {
                    expandedBody(presented)
                        .transition(.opacity)
                }
            }
        }
        .font(DesignTokens.typeCallout)
    }

    private func headerButton(_ presented: PresentedStepGroup) -> some View {
        Button {
            if reduceMotion {
                isExpanded.toggle()
            } else {
                withAnimation(.easeInOut(duration: 0.16)) {
                    isExpanded.toggle()
                }
            }
        } label: {
            HStack(spacing: 8) {
                if presented.working {
                    ProgressView()
                        .controlSize(.mini)
                        .frame(width: 16, height: 16)
                } else {
                    Image(systemName: presented.headerSymbol)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(secondaryColor)
                        .frame(width: 16, height: 16)
                        .accessibilityHidden(true)
                }

                Text(verbatim: presented.headerTitle)
                    .font(.system(size: compactTouch ? 13.5 : 12.5, weight: .medium))
                    .foregroundStyle(isExpanded ? primaryColor : secondaryColor)
                    .lineLimit(1)
                    .truncationMode(.tail)

                if !isExpanded && !presented.previewFiles.isEmpty {
                    HStack(spacing: 3) {
                        ForEach(presented.previewFiles) { file in
                            FileTypeIcon(path: file.path, size: 11)
                        }
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(chipFill, in: Capsule())
                }

                if presented.failedCount > 0 {
                    Text("\(presented.failedCount) failed")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(DesignTokens.statusFailed)
                        .fixedSize()
                }

                Spacer(minLength: 4)

                groupDurationView

                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(mutedColor)
                    .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    .accessibilityHidden(true)
            }
            .padding(.vertical, compactTouch ? 4 : 2)
            .frame(minHeight: compactTouch ? DesignTokens.targetTouch : DesignTokens.targetDesktop)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
    }

    private func expandedBody(_ presented: PresentedStepGroup) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let sharedWhy = presented.sharedWhy {
                Text(verbatim: sharedWhy)
                    .font(.system(size: compactTouch ? 12.5 : 11.5))
                    .foregroundStyle(mutedColor)
                    .fixedSize(horizontal: false, vertical: true)
            }

            ForEach(presented.items) { item in
                stepRow(item, isStandalone: false)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.leading, 20)
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 1)
                .fill(railColor)
                .frame(width: 1.5)
                .padding(.leading, 7)
                .padding(.vertical, 3)
        }
        .padding(.bottom, 4)
    }

    private func stepRow(_ item: PresentedStep, isStandalone: Bool) -> some View {
        let showingRaw = expandedRawSteps.contains(item.id)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                if item.working {
                    ProgressView()
                        .controlSize(.mini)
                        .frame(width: 14, height: 14)
                } else {
                    Image(systemName: item.ok == false ? "xmark.circle.fill" : item.symbol)
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(item.ok == false ? DesignTokens.statusFailed : kindTint(item.kind))
                        .frame(width: 14, alignment: .center)
                        .accessibilityHidden(true)
                }

                VStack(alignment: .leading, spacing: 4) {
                    StepChipFlowLayout(horizontalSpacing: 5, verticalSpacing: 4) {
                        Text(verbatim: item.verb)
                            .font(.system(size: compactTouch ? 13 : 12, weight: .medium))
                            .foregroundStyle(item.ok == false ? DesignTokens.statusFailed : primaryColor)

                        ForEach(item.files) { file in
                            fileChip(file)
                        }

                        ForEach(item.badges, id: \.self) { badge in
                            commandBadge(badge)
                        }

                        if let detail = item.detail, !detail.isEmpty {
                            Text(verbatim: detail)
                                .font(.system(size: compactTouch ? 12.5 : 11.5))
                                .foregroundStyle(secondaryColor)
                                .lineLimit(2)
                        }

                        if item.ok == false {
                            Text("Failed")
                                .font(.system(size: 10.5, weight: .semibold))
                                .foregroundStyle(DesignTokens.statusFailed)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(DesignTokens.statusFailed.opacity(0.14), in: Capsule())
                        }
                    }

                    if let why = item.why {
                        Text(verbatim: why)
                            .font(.system(size: compactTouch ? 12 : 11.5))
                            .foregroundStyle(mutedColor)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if showingRaw, let raw = item.rawCommand {
                        Text(verbatim: raw)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(secondaryColor)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(codeBlockFill, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.field, style: .continuous))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if let duration = item.duration {
                    Text(verbatim: duration)
                        .font(.system(size: 11))
                        .monospacedDigit()
                        .foregroundStyle(mutedColor)
                        .fixedSize()
                }

                if !isStandalone, item.rawCommand != nil {
                    Button {
                        if showingRaw {
                            expandedRawSteps.remove(item.id)
                        } else {
                            expandedRawSteps.insert(item.id)
                        }
                    } label: {
                        Image(systemName: showingRaw ? "chevron.up" : "ellipsis")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundStyle(mutedColor)
                            .frame(
                                width: compactTouch ? DesignTokens.targetTouch : 20,
                                height: compactTouch ? DesignTokens.targetTouch : 20,
                                alignment: compactTouch ? .trailing : .center
                            )
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help(showingRaw ? "Hide full command" : "Show full command")
                    .accessibilityLabel(showingRaw ? "Hide full command" : "Show full command")
                }
            }
        }
    }

    private func fileChip(_ file: PresentedStepFile) -> some View {
        HStack(spacing: 4) {
            FileTypeIcon(path: file.path, size: 12)
            Text(verbatim: file.name)
                .font(.system(size: compactTouch ? 12 : 11.5, weight: .medium, design: .monospaced))
                .foregroundStyle(primaryColor)
                .lineLimit(1)
            if let range = file.lineRange {
                Text(verbatim: ":\(range)")
                    .font(.system(size: compactTouch ? 11 : 10.5, design: .monospaced))
                    .foregroundStyle(mutedColor)
                    .lineLimit(1)
            }
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(chipFill, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous)
                .strokeBorder(chipStroke, lineWidth: 0.5)
        )
        .help(file.path)
    }

    private func commandBadge(_ text: String) -> some View {
        Text(verbatim: text)
            .font(.system(size: compactTouch ? 11.5 : 11, design: .monospaced))
            .foregroundStyle(secondaryColor)
            .lineLimit(1)
            .truncationMode(.tail)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(chipFill, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous)
                    .strokeBorder(chipStroke, lineWidth: 0.5)
            )
    }

    @ViewBuilder
    private var groupDurationView: some View {
        if group.working {
            TimelineView(.periodic(from: .now, by: 1)) { time in
                if let duration = durationText(at: time.date) {
                    Text(verbatim: duration)
                        .font(.system(size: 11.5))
                        .monospacedDigit()
                        .foregroundStyle(mutedColor)
                        .fixedSize()
                }
            }
        } else if let duration = durationText(at: .distantPast) {
            Text(verbatim: duration)
                .font(.system(size: 11.5))
                .monospacedDigit()
                .foregroundStyle(mutedColor)
                .fixedSize()
        }
    }

    private func durationText(at date: Date) -> String? {
        if let current = group.steps.last(where: \.working) {
            guard let start = RelativeTime.date(current.startedAt) else { return nil }
            let seconds = Int(max(0, date.timeIntervalSince(start)))
            return switch seconds {
            case 1..<60: "\(seconds)s"
            case 60..<3600: "\(seconds / 60)m \(seconds % 60)s"
            case 3600..<86400: "\(seconds / 3600)h \(seconds % 3600 / 60)m"
            default: nil
            }
        }
        return group.duration(now: date)
    }

    private func kindTint(_ kind: PresentedStep.Kind) -> Color {
        switch kind {
        case .read: .blue
        case .edit: .orange
        case .search: .purple
        case .git: .teal
        case .build: .indigo
        case .test: DesignTokens.statusDone
        case .command: secondaryColor
        case .lookup: .cyan
        case .plan: DesignTokens.tintAction
        case .delegate: DesignTokens.statusNeeds
        case .tool: secondaryColor
        }
    }

    private var primaryColor: Color {
        DesignTokens.textPrimary
    }

    private var secondaryColor: Color {
        #if os(macOS)
        return themed ? themeSecondary : DesignTokens.textSecondary
        #else
        return DesignTokens.textSecondary
        #endif
    }

    private var mutedColor: Color {
        secondaryColor.opacity(0.78)
    }

    private var chipFill: Color {
        #if os(macOS)
        return themed ? themeColors.surfaceField.opacity(0.92) : Color.primary.opacity(0.06)
        #else
        return DesignTokens.surfaceField
        #endif
    }

    private var chipStroke: Color {
        DesignTokens.separator.opacity(0.55)
    }

    private var codeBlockFill: Color {
        #if os(macOS)
        return themed ? themeColors.surfaceField : Color.primary.opacity(0.05)
        #else
        return DesignTokens.surfaceField
        #endif
    }

    private var railColor: Color {
        DesignTokens.separator.opacity(0.65)
    }
}

private struct StepChipFlowLayout: Layout {
    var horizontalSpacing: CGFloat = 5
    var verticalSpacing: CGFloat = 4

    private struct Row {
        var indices: [Int]
        var sizes: [CGSize]
        var height: CGFloat
        var width: CGFloat
    }

    private func computeRows(subviews: Subviews, maxWidth: CGFloat) -> [Row] {
        var rows: [Row] = []
        var currentIndices: [Int] = []
        var currentSizes: [CGSize] = []
        var currentWidth: CGFloat = 0
        var currentHeight: CGFloat = 0

        for (index, view) in subviews.enumerated() {
            let size = view.sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
            let addedWidth = currentIndices.isEmpty ? size.width : horizontalSpacing + size.width
            if !currentIndices.isEmpty && currentWidth + addedWidth > maxWidth {
                rows.append(Row(indices: currentIndices, sizes: currentSizes, height: currentHeight, width: currentWidth))
                currentIndices = [index]
                currentSizes = [size]
                currentWidth = size.width
                currentHeight = size.height
            } else {
                currentIndices.append(index)
                currentSizes.append(size)
                currentWidth += addedWidth
                currentHeight = max(currentHeight, size.height)
            }
        }
        if !currentIndices.isEmpty {
            rows.append(Row(indices: currentIndices, sizes: currentSizes, height: currentHeight, width: currentWidth))
        }
        return rows
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        let rows = computeRows(subviews: subviews, maxWidth: maxWidth)
        let totalHeight = rows.reduce(CGFloat(0)) { $0 + $1.height }
            + CGFloat(max(0, rows.count - 1)) * verticalSpacing
        let totalWidth = rows.map(\.width).max() ?? 0
        return CGSize(width: min(totalWidth, maxWidth), height: totalHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let rows = computeRows(subviews: subviews, maxWidth: bounds.width)
        var currentY = bounds.minY
        for row in rows {
            var currentX = bounds.minX
            for (index, size) in zip(row.indices, row.sizes) {
                let yOffset = (row.height - size.height) / 2
                subviews[index].place(
                    at: CGPoint(x: currentX, y: currentY + yOffset),
                    proposal: ProposedViewSize(size)
                )
                currentX += size.width + horizontalSpacing
            }
            currentY += row.height + verticalSpacing
        }
    }
}
