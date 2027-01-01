import Observation
import SwiftUI
import ToolrollShared

@MainActor
@Observable
public final class StepFoldState {
    public var openIDs: Set<String> = []

    public init(openIDs: Set<String> = []) {
        self.openIDs = openIDs
    }

    public func isExpanded(_ group: TaskChatSteps) -> Bool {
        openIDs.contains(group.id) || group.steps.contains { openIDs.contains($0.id) }
    }

    public func toggle(_ group: TaskChatSteps) {
        if isExpanded(group) {
            openIDs.subtract(group.steps.map(\.id) + [group.id])
        } else {
            openIDs.insert(group.id)
            if let last = group.steps.last {
                openIDs.insert(last.id)
            }
        }
    }
}

public struct TaskStepsDisclosureRow: View {
    private let group: TaskChatSteps
    private let compactTouch: Bool
    private let foldState: StepFoldState?
    private let expandedIDs: Binding<Set<String>>?
    @State private var localExpanded: Bool
    @State private var expandedRawSteps = Set<String>()
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .footnote) private var headerIconSide: CGFloat = 16
    @ScaledMetric(relativeTo: .footnote) private var stepIconWidth: CGFloat = 14
    @ScaledMetric(relativeTo: .caption) private var fileIconSize: CGFloat = 12
    @ScaledMetric(relativeTo: .caption) private var previewIconSize: CGFloat = 11
    #if os(macOS)
    @Environment(\.toolrollThemeColors) private var themeColors
    @Environment(\.toolrollThemedSurfaces) private var themed
    @Environment(\.toolrollSecondary) private var themeSecondary
    #endif

    public init(
        group: TaskChatSteps,
        compactTouch: Bool = false,
        initiallyExpanded: Bool = false,
        foldState: StepFoldState? = nil,
        expandedIDs: Binding<Set<String>>? = nil
    ) {
        self.group = group
        self.compactTouch = compactTouch
        self.foldState = foldState
        self.expandedIDs = expandedIDs
        self._localExpanded = State(initialValue: initiallyExpanded)
    }

    private var isExpanded: Bool {
        if let foldState {
            return foldState.isExpanded(group)
        }
        if let expandedIDs {
            let set = expandedIDs.wrappedValue
            return set.contains(group.id) || group.steps.contains { set.contains($0.id) }
        }
        return localExpanded
    }

    private func toggleExpanded() {
        let perform = {
            if let foldState {
                foldState.toggle(group)
            } else if let expandedIDs {
                var set = expandedIDs.wrappedValue
                let shown = set.contains(group.id) || group.steps.contains { set.contains($0.id) }
                if shown {
                    set.subtract(group.steps.map(\.id) + [group.id])
                } else {
                    set.insert(group.id)
                    if let last = group.steps.last {
                        set.insert(last.id)
                    }
                }
                expandedIDs.wrappedValue = set
            } else {
                localExpanded.toggle()
            }
        }
        if reduceMotion {
            perform()
        } else {
            withAnimation(.easeInOut(duration: 0.16)) {
                perform()
            }
        }
    }

    public var body: some View {
        let header = group.collapsedHeader(now: .distantPast)
        VStack(alignment: .leading, spacing: 6) {
            if header.isSingleSimple, let only = header.singleItem {
                stepRow(only, isStandalone: true)
                    .frame(minHeight: compactTouch ? DesignTokens.targetTouch : DesignTokens.targetDesktop)
            } else {
                headerButton(header)
                if isExpanded {
                    expandedBody(group.presented(now: .distantPast))
                        .transition(.opacity)
                }
            }
        }
        .font(DesignTokens.typeCallout)
    }

    private func headerButton(_ header: PresentedStepHeader) -> some View {
        Button(action: toggleExpanded) {
            HStack(spacing: 8) {
                if header.working {
                    ProgressView()
                        .controlSize(.mini)
                        .frame(width: headerIconSide, height: headerIconSide)
                } else {
                    Image(systemName: header.headerSymbol)
                        .font(DesignTokens.typeFootnote.weight(.medium))
                        .foregroundStyle(secondaryColor)
                        .frame(width: headerIconSide, height: headerIconSide)
                        .accessibilityHidden(true)
                }

                Text(verbatim: header.headerTitle)
                    .font(DesignTokens.typeFootnote.weight(.medium))
                    .foregroundStyle(isExpanded ? primaryColor : secondaryColor)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)

                if !isExpanded && !header.previewFiles.isEmpty {
                    HStack(spacing: 3) {
                        ForEach(header.previewFiles) { file in
                            FileTypeIcon(path: file.path, size: previewIconSize)
                        }
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(chipFill, in: Capsule())
                }

                if header.failedCount > 0 {
                    Text("\(header.failedCount) failed")
                        .font(DesignTokens.typeCaption.weight(.medium))
                        .foregroundStyle(DesignTokens.statusFailed)
                        .fixedSize()
                }

                Spacer(minLength: 4)

                groupDurationView

                Image(systemName: "chevron.right")
                    .font(DesignTokens.typeCaption.weight(.semibold))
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
        LazyVStack(alignment: .leading, spacing: 8) {
            if let sharedWhy = presented.sharedWhy {
                Text(verbatim: sharedWhy)
                    .font(DesignTokens.typeCaption)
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
            Capsule()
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
                        .frame(width: stepIconWidth, height: stepIconWidth)
                } else {
                    Image(systemName: item.ok == false ? "xmark.circle.fill" : item.symbol)
                        .font(DesignTokens.typeCaption.weight(.medium))
                        .foregroundStyle(item.ok == false ? DesignTokens.statusFailed : kindTint(item.kind))
                        .frame(width: stepIconWidth, alignment: .center)
                        .accessibilityHidden(true)
                }

                VStack(alignment: .leading, spacing: 4) {
                    StepChipFlowLayout(horizontalSpacing: 5, verticalSpacing: 4) {
                        Text(verbatim: item.verb)
                            .font(DesignTokens.typeFootnote.weight(.medium))
                            .foregroundStyle(item.ok == false ? DesignTokens.statusFailed : primaryColor)

                        ForEach(item.files) { file in
                            fileChip(file)
                        }

                        ForEach(item.badges, id: \.self) { badge in
                            commandBadge(badge)
                        }

                        if let detail = item.detail, !detail.isEmpty {
                            Text(verbatim: detail)
                                .font(DesignTokens.typeCaption)
                                .foregroundStyle(secondaryColor)
                                .lineLimit(2)
                        }

                        if item.ok == false {
                            Text("Failed")
                                .font(DesignTokens.typeCaption.weight(.semibold))
                                .foregroundStyle(DesignTokens.statusFailed)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(DesignTokens.statusFailed.opacity(0.14), in: Capsule())
                        }
                    }

                    if let why = item.why {
                        Text(verbatim: why)
                            .font(DesignTokens.typeCaption)
                            .foregroundStyle(mutedColor)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if showingRaw, let raw = item.rawCommand {
                        Text(verbatim: raw)
                            .font(DesignTokens.typeMono)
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
                        .font(DesignTokens.typeCaption)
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
                            .font(DesignTokens.typeCaption.weight(.medium))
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
            FileTypeIcon(path: file.path, size: fileIconSize)
            Text(verbatim: file.name)
                .font(DesignTokens.typeMono.weight(.medium))
                .foregroundStyle(primaryColor)
                .lineLimit(1)
            if let range = file.lineRange {
                Text(verbatim: ":\(range)")
                    .font(DesignTokens.typeMono)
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
            .font(DesignTokens.typeMono)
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
                        .font(DesignTokens.typeCaption)
                        .monospacedDigit()
                        .foregroundStyle(mutedColor)
                        .fixedSize()
                }
            }
        } else if let duration = durationText(at: .distantPast) {
            Text(verbatim: duration)
                .font(DesignTokens.typeCaption)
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
        case .read, .lookup, .plan: DesignTokens.tintAction
        case .edit, .delegate: DesignTokens.statusNeeds
        case .search, .build, .git: DesignTokens.statusWorking
        case .test: DesignTokens.statusDone
        case .command, .tool: secondaryColor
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
